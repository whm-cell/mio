import { HTTP_STATUS } from '@mio/foundation/http-status';
import { ONELINK_ORIGIN } from './models.ts';
import type { ModelTransport } from './models.ts';

const MODELS_PATH = '/api/v1/models';
export const DETAIL_BYTES = 512 * 1024;
const LIST_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 10_000;
export const MAX_CONCURRENCY = 4;

type SpecWarningCode =
  | 'MAX_OUTPUT_MISSING'
  | 'CONTEXT_UNIT_SUSPECT'
  | 'MAX_OUTPUT_EXCEEDS_CONTEXT'
  | 'CHANNEL_LIMITS_DIVERGED';

type SpecFailure = {
  status: 'failed';
  errorCode:
    | 'UPSTREAM_TIMEOUT'
    | 'UPSTREAM_RATE_LIMITED'
    | 'UPSTREAM_UNAVAILABLE'
    | 'UPSTREAM_RESPONSE_INVALID';
};

type AvailableSpec = {
  rawModelId: string;
  status: 'ok';
  contextWindow: number | null;
  maxOutputTokens: number | null;
  supportsVision: boolean | null;
  contextRange: [number, number] | null;
  maxOutputRange: [number, number] | null;
  activeChannelCount: number;
  warnings: SpecWarningCode[];
};

export type OneLinkModelSpecItem =
  AvailableSpec | ({ rawModelId: string } & ({ status: 'not_found' } | SpecFailure));

type JsonObject = Record<string, unknown>;
type ContextDeclaration = { value: number | null; suspect: boolean };
const INVALID_FIELD = Symbol('invalid OneLink specification field');
type ModelWindow = ContextDeclaration | typeof INVALID_FIELD;
type ListResult = { status: 'ok'; windows: Map<string, ModelWindow> } | SpecFailure;
const INVALID_RESPONSE = { status: 'failed', errorCode: 'UPSTREAM_RESPONSE_INVALID' } as const;

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export async function readModelDocument(
  url: string,
  accept: string,
  byteLimit: number,
  cancellation: AbortSignal,
  transport: ModelTransport,
): Promise<{ status: 'ok'; httpStatus: number; text: string } | SpecFailure> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = AbortSignal.any([cancellation, timeout]);
  try {
    signal.throwIfAborted();
    const response = await transport(url, {
      method: 'GET',
      redirect: 'error',
      signal,
      headers: { accept },
    });
    if (!response.ok || signal.aborted) {
      void response.body?.cancel().catch(() => {});
      signal.throwIfAborted();
      return {
        status: 'failed',
        errorCode:
          response.status === HTTP_STATUS.TOO_MANY_REQUESTS
            ? 'UPSTREAM_RATE_LIMITED'
            : 'UPSTREAM_UNAVAILABLE',
      };
    }

    const reader = response.body?.getReader();
    if (!reader) return INVALID_RESPONSE;
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        signal.throwIfAborted();
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > byteLimit) return INVALID_RESPONSE;
        chunks.push(part.value);
      }
    } finally {
      void reader.cancel().catch(() => {});
    }
    signal.throwIfAborted();

    try {
      const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
      return { status: 'ok', httpStatus: response.status, text: raw };
    } catch {
      return INVALID_RESPONSE;
    }
  } catch {
    return {
      status: 'failed',
      errorCode:
        timeout.aborted && !cancellation.aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNAVAILABLE',
    };
  }
}

async function requestJson(
  path: string,
  byteLimit: number,
  cancellation: AbortSignal,
  transport: ModelTransport,
): Promise<{ status: 'ok'; httpStatus: number; value: JsonObject } | SpecFailure> {
  const response = await readModelDocument(
    `${ONELINK_ORIGIN}${path}`,
    'application/json',
    byteLimit,
    cancellation,
    transport,
  );
  if (response.status === 'failed') return response;
  try {
    const value: unknown = JSON.parse(response.text);
    return isObject(value)
      ? { status: 'ok', httpStatus: response.httpStatus, value }
      : INVALID_RESPONSE;
  } catch (error) {
    if (error instanceof SyntaxError) return INVALID_RESPONSE;
    throw error;
  }
}

function tokenCount(value: unknown, unit: unknown): number | null | typeof INVALID_FIELD {
  const normalizedUnit = unit === 'K' ? 'k' : unit === 'M' ? 'm' : unit;
  if (
    normalizedUnit != null &&
    normalizedUnit !== '' &&
    normalizedUnit !== 'k' &&
    normalizedUnit !== 'm'
  ) {
    return INVALID_FIELD;
  }
  if (value == null || value === 0) return null;
  if (typeof value !== 'number' || (normalizedUnit !== 'k' && normalizedUnit !== 'm')) {
    return INVALID_FIELD;
  }
  const places = normalizedUnit === 'k' ? 3 : 6;
  // Exponent notation here is either below one token or beyond the safe integer limit.
  const decimal = /^(\d+)(?:\.(\d+))?$/.exec(String(value));
  if (!decimal) return INVALID_FIELD;
  const [, whole, fraction = ''] = decimal;
  if (fraction.length > places) return INVALID_FIELD;
  const tokens = Number(whole! + fraction.padEnd(places, '0'));
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : INVALID_FIELD;
}

function readContext(model: JsonObject): ModelWindow {
  const { contextWindow, contextWindowUnit } = model;
  const value = tokenCount(contextWindow, contextWindowUnit);
  if (value === INVALID_FIELD) return INVALID_FIELD;
  const unit = typeof contextWindowUnit === 'string' ? contextWindowUnit.toLowerCase() : '';
  return { value, suspect: unit === 'k' && value !== null && value <= 8_000 };
}

function limitRange(values: number[]): [number, number] | null {
  if (!values.length) return null;
  return [Math.min(...values), Math.max(...values)];
}

function applyContext(
  spec: AvailableSpec,
  context: ContextDeclaration,
  comparedOutput = spec.maxOutputRange?.[1] ?? spec.maxOutputTokens,
): AvailableSpec {
  if (context.suspect) {
    return {
      ...spec,
      contextWindow: null,
      contextRange: null,
      warnings: [...spec.warnings, 'CONTEXT_UNIT_SUSPECT'],
    };
  }
  if (context.value !== null && comparedOutput !== null && comparedOutput > context.value) {
    return {
      ...spec,
      contextWindow: context.value,
      maxOutputTokens: null,
      maxOutputRange: null,
      warnings: [...spec.warnings, 'MAX_OUTPUT_EXCEEDS_CONTEXT'],
    };
  }
  return { ...spec, contextWindow: context.value };
}

function normalizeDetail(
  rawModelId: string,
  model: JsonObject,
  resources: unknown[],
): OneLinkModelSpecItem {
  const contexts: number[] = [];
  const outputs: number[] = [];
  let activeChannelCount = 0;
  let visionChannels = 0;
  let textOnlyChannel = false;
  let suspectContext = false;
  let exceedsContext = false;
  for (const resource of resources) {
    if (!isObject(resource)) return { rawModelId, ...INVALID_RESPONSE };
    if (resource.status !== 1) continue;
    activeChannelCount += 1;
    const context = readContext(resource);
    const output = tokenCount(resource.maxOutputTokens, resource.maxOutputTokensUnit);
    const vision = resource.supportsImageRecognition;
    if (
      context === INVALID_FIELD ||
      output === INVALID_FIELD ||
      (vision != null && typeof vision !== 'boolean')
    ) {
      return { rawModelId, ...INVALID_RESPONSE };
    }
    if (context.value !== null) contexts.push(context.value);
    if (output !== null) outputs.push(output);
    if (context.suspect) suspectContext = true;
    if (output !== null && context.value !== null && output > context.value) exceedsContext = true;
    if (vision === true) visionChannels += 1;
    if (vision === false) textOnlyChannel = true;
  }
  const contextRange = limitRange(contexts);
  const maxOutputRange = limitRange(outputs);
  const contextDiverged = contextRange !== null && contextRange[0] !== contextRange[1];
  const outputDiverged = maxOutputRange !== null && maxOutputRange[0] !== maxOutputRange[1];
  const supportsVision = textOnlyChannel
    ? false
    : activeChannelCount > 0 && visionChannels === activeChannelCount
      ? true
      : null;
  const warnings: SpecWarningCode[] = [];
  if (!maxOutputRange) warnings.push('MAX_OUTPUT_MISSING');
  if (exceedsContext) warnings.push('MAX_OUTPUT_EXCEEDS_CONTEXT');
  if (contextDiverged || outputDiverged) warnings.push('CHANNEL_LIMITS_DIVERGED');

  const spec: AvailableSpec = {
    rawModelId,
    status: 'ok',
    contextWindow: null,
    maxOutputTokens: exceedsContext ? null : (maxOutputRange?.[0] ?? null),
    supportsVision,
    contextRange: contextDiverged ? contextRange : null,
    maxOutputRange: !exceedsContext && outputDiverged ? maxOutputRange : null,
    activeChannelCount,
    warnings,
  };
  if (suspectContext || contextRange) {
    return applyContext(
      spec,
      { value: contextRange?.[0] ?? null, suspect: suspectContext },
      spec.maxOutputTokens,
    );
  }
  const modelWindow = readContext(model);
  if (modelWindow === INVALID_FIELD) return { rawModelId, ...INVALID_RESPONSE };
  return applyContext(spec, modelWindow);
}

async function fetchDetail(
  rawModelId: string,
  cancellation: AbortSignal,
  transport: ModelTransport,
): Promise<OneLinkModelSpecItem> {
  const result = await requestJson(
    `${MODELS_PATH}/${encodeURIComponent(rawModelId)}`,
    DETAIL_BYTES,
    cancellation,
    transport,
  );
  if (result.status === 'failed') return { rawModelId, ...result };
  const { code, data } = result.value;
  if (result.httpStatus === HTTP_STATUS.OK && code === 50301 && data === null) {
    return { rawModelId, status: 'not_found' };
  }
  if (
    code !== 0 ||
    !isObject(data) ||
    data.modelId !== rawModelId ||
    !Array.isArray(data.resources)
  ) {
    return { rawModelId, ...INVALID_RESPONSE };
  }
  return normalizeDetail(rawModelId, data, data.resources);
}

async function fetchList(
  cancellation: AbortSignal,
  transport: ModelTransport,
): Promise<ListResult> {
  const result = await requestJson(
    `${MODELS_PATH}?listRequest.getAll=true`,
    LIST_BYTES,
    cancellation,
    transport,
  );
  if (result.status === 'failed') return result;
  const { code, data } = result.value;
  if (code !== 0 || !isObject(data) || !Array.isArray(data.models)) return INVALID_RESPONSE;
  const windows = new Map<string, ModelWindow>();
  for (const model of data.models) {
    if (!isObject(model) || typeof model.modelId !== 'string') return INVALID_RESPONSE;
    const { modelId } = model;
    windows.set(modelId, windows.has(modelId) ? INVALID_FIELD : readContext(model));
  }
  return { status: 'ok', windows };
}

function needsList(item: OneLinkModelSpecItem): item is AvailableSpec {
  return (
    item.status === 'ok' &&
    item.contextWindow === null &&
    !item.warnings.includes('CONTEXT_UNIT_SUSPECT')
  );
}

export async function fetchModelSpecs(
  rawModelIds: readonly string[],
  cancellation: AbortSignal,
  transport: ModelTransport = fetch,
): Promise<OneLinkModelSpecItem[]> {
  const items: OneLinkModelSpecItem[] = [];
  let nextIndex = 0;
  let list: Promise<ListResult> | undefined;
  const worker = async () => {
    while (nextIndex < rawModelIds.length) {
      const index = nextIndex++;
      const item = await fetchDetail(rawModelIds[index]!, cancellation, transport);
      items[index] = item;
      if (needsList(item) && !list) {
        // The worker owns this slot until the shared list request settles.
        list = fetchList(cancellation, transport);
        await list;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENCY, rawModelIds.length) }, worker));
  if (!list) return items;
  const result = await list;
  return items.map((item) => {
    if (!needsList(item)) return item;
    if (result.status === 'failed') return { rawModelId: item.rawModelId, ...result };
    const context = result.windows.get(item.rawModelId);
    if (context === INVALID_FIELD) return { rawModelId: item.rawModelId, ...INVALID_RESPONSE };
    return context ? applyContext(item, context) : item;
  });
}
