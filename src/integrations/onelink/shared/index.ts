import type {
  ImageAssetRef,
  ImageInput,
  ImageRouteConfig,
} from '../../../generations/image/contracts.ts';
import type { ImageQueryDiagnostics } from '../../../generations/image/execution.ts';
import type { withPublicHttps } from '../../outbound/http.ts';
import { extractUpstreamErrorMessage, readBoundedErrorJson } from '../../outbound/public-error.ts';

export interface ImageObservation {
  requestId?: string;
  generatedImages?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export type AsyncImageObservationPath =
  'task_id' | 'state' | 'creations' | 'data' | 'code' | 'error' | 'other';

export type AsyncImageErrorCategory =
  | 'none'
  | 'auth'
  | 'rate_limit'
  | 'rejected'
  | 'upstream'
  | 'missing_task_id'
  | 'invalid_task_id'
  | 'malformed_response'
  | 'transport'
  | 'aborted';

export interface AsyncImageObservation {
  statusCode?: number;
  requestIdPresent?: boolean;
  responsePaths?: AsyncImageObservationPath[];
  taskIdPresent?: boolean;
  errorCategory?: AsyncImageErrorCategory;
}

export type ImageResultMode = 'buffer' | 'deferred';

export type ImageResult =
  | { base64: string; format?: 'png' | 'jpeg' | 'webp' }
  | { download: (consume: (response: Response) => Promise<void>) => Promise<void> };

export type ImageSubmission =
  | {
      state: 'returned';
      images: (ImageResult | null)[];
      observation?: ImageObservation;
    }
  | { state: 'unknown'; code: 'IMAGE_SUBMISSION_UNKNOWN'; observation?: ImageObservation }
  | {
      state: 'rejected';
      publicMessage?: string;
      code:
        | 'IMAGE_INPUT_INVALID'
        | 'IMAGE_AUTH'
        | 'IMAGE_LIMITED'
        | 'IMAGE_REJECTED'
        | 'IMAGE_MODEL_NOT_FOUND';
      observation?: ImageObservation;
    };

export type AsyncImageSubmission =
  | { state: 'submitted'; upstreamTaskId: string; observation?: AsyncImageObservation }
  | {
      state: 'unknown';
      code: 'IMAGE_SUBMISSION_UNKNOWN';
      observation?: AsyncImageObservation;
    }
  | {
      state: 'rejected';
      publicMessage?: string;
      code:
        | 'IMAGE_INPUT_INVALID'
        | 'IMAGE_AUTH'
        | 'IMAGE_LIMITED'
        | 'IMAGE_REJECTED'
        | 'IMAGE_MODEL_NOT_FOUND'
        | 'IMAGE_HANDLER_UNAVAILABLE';
      observation?: AsyncImageObservation;
    };

export type AsyncImageQuery = (
  | { state: 'processing'; upstreamTaskId: string }
  | {
      state: 'returned';
      upstreamTaskId: string;
      images: (ImageResult | null)[];
    }
  | { state: 'failed'; code: 'IMAGE_QUERY_FAILED' | 'IMAGE_QUERY_LIMIT'; publicMessage?: string }
  | { state: 'retry'; code: 'IMAGE_QUERY_UNKNOWN' }
  | { state: 'unknown'; code: 'IMAGE_QUERY_UNKNOWN' }
) &
  ImageQueryDiagnostics;

export const ASYNC_QUERY_RETRY = { state: 'retry', code: 'IMAGE_QUERY_UNKNOWN' } as const;
export const ASYNC_QUERY_UNKNOWN = { state: 'unknown', code: 'IMAGE_QUERY_UNKNOWN' } as const;
export const ASYNC_QUERY_FAILED = { state: 'failed', code: 'IMAGE_QUERY_FAILED' } as const;

export function observeAsyncImageQuery(
  outcome: AsyncImageQuery,
  diagnostics: Omit<ImageQueryDiagnostics, 'queryOutcome'> = {},
): AsyncImageQuery {
  return { ...outcome, ...diagnostics, queryOutcome: outcome.state };
}

export function retryableImageHttpStatus(status: number): boolean {
  return status === 404 || status === 408 || status === 429 || (status >= 500 && status <= 599);
}

export interface AsyncImageTransport {
  submit(input: ImageInput, apiKey: string, signal: AbortSignal): Promise<AsyncImageSubmission>;
  query(
    input: ImageInput,
    apiKey: string,
    upstreamTaskId: string,
    queryAttempt: number,
    signal: AbortSignal,
  ): Promise<AsyncImageQuery>;
}

export type ReadImage = (ref: ImageAssetRef, signal: AbortSignal) => Promise<Uint8Array>;

const ASYNC_JSON_BODY_LIMIT = 1024 * 1024;
export const SYNC_JSON_BODY_LIMIT = 128 * 1024 * 1024;

const ASYNC_OBSERVATION_PATHS = [
  'task_id',
  'state',
  'creations',
  'data',
  'code',
  'error',
  'other',
] as const satisfies readonly AsyncImageObservationPath[];

const ASYNC_ERROR_CATEGORIES = [
  'none',
  'auth',
  'rate_limit',
  'rejected',
  'upstream',
  'missing_task_id',
  'invalid_task_id',
  'malformed_response',
  'transport',
  'aborted',
] as const satisfies readonly AsyncImageErrorCategory[];

export function jsonObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function imageExtension(contentType: ImageAssetRef['contentType']): string {
  return contentType === 'image/jpeg' ? 'jpg' : contentType.slice('image/'.length);
}

export function dataUrlFromBytes(
  bytes: Uint8Array,
  contentType: ImageAssetRef['contentType'],
): string {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  return `data:${contentType};base64,${data}`;
}

export function matchesImageSignature(
  bytes: Uint8Array,
  contentType: ImageAssetRef['contentType'],
): boolean {
  if (contentType === 'image/png')
    return Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  if (contentType === 'image/jpeg') return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  return (
    Buffer.from(bytes.subarray(0, 4)).toString('ascii') === 'RIFF' &&
    Buffer.from(bytes.subarray(8, 12)).toString('ascii') === 'WEBP'
  );
}

export function base64ImageResult(
  base64: string,
  input: ImageInput,
  route: ImageRouteConfig,
): ImageResult {
  // An explicit format stays authoritative for the container check during materialization.
  if (input.output_format || route.outputSpec.fixedOutputFormat) return { base64 };
  const prefix = Buffer.from(base64.slice(0, 16), 'base64');
  const format = (['png', 'jpeg', 'webp'] as const).find((candidate) =>
    matchesImageSignature(prefix, `image/${candidate}`),
  );
  return format ? { base64, format } : { base64 };
}

// Validate without a repeated-group regexp: large image bodies can overflow its stack.
export function validBase64(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length % 4 !== 0) return false;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  for (let index = 0; index < value.length - padding; index++) {
    const code = value.charCodeAt(index);
    if (!(
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 43 ||
      code === 47
    ))
      return false;
  }
  return true;
}

function safeResultUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    return url;
  } catch {
    return null;
  }
}

async function readResultBytes(response: Response): Promise<Buffer | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > SYNC_JSON_BODY_LIMIT) return null;
      chunks.push(part.value);
    }
    return Buffer.concat(chunks, total);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function downloadResultImage(
  rawUrl: unknown,
  download: typeof withPublicHttps,
  signal: AbortSignal,
  mode: ImageResultMode = 'buffer',
): Promise<ImageResult | null> {
  const url = safeResultUrl(rawUrl);
  return url ? downloadPublicImage(url, download, signal, mode, false) : null;
}

async function downloadPublicImage(
  url: URL,
  download: typeof withPublicHttps,
  signal: AbortSignal,
  mode: ImageResultMode,
  query: boolean,
): Promise<ImageResult | null> {
  if (mode === 'deferred') {
    return {
      download: async (consume) => {
        await download(url, signal, consume);
      },
    };
  }
  return download(url, signal, async (result) => {
    if (!result.ok) {
      await result.body?.cancel().catch(() => {});
      if (query && retryableImageHttpStatus(result.status))
        throw new Error('IMAGE_DOWNLOAD_FAILED');
      return null;
    }
    const bytes = await readResultBytes(result);
    if (!bytes) return null;
    const contentType = (['image/png', 'image/jpeg', 'image/webp'] as const).find((type) =>
      matchesImageSignature(bytes, type),
    );
    if (!contentType) return null;
    return {
      base64: bytes.toString('base64'),
      format: contentType.slice('image/'.length) as 'png' | 'jpeg' | 'webp',
    };
  });
}

export async function readAsyncJson(
  response: Response,
  signal?: AbortSignal,
): Promise<{ payload: Record<string, unknown> | null; malformed: boolean; readFailed: boolean }> {
  if (!response.ok) {
    const payload = await readBoundedErrorJson(response, signal);
    return { payload, malformed: payload === null, readFailed: false };
  }
  const reader = response.body?.getReader();
  if (!reader) return { payload: null, malformed: true, readFailed: false };
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > ASYNC_JSON_BODY_LIMIT)
        return { payload: null, malformed: true, readFailed: false };
      chunks.push(part.value);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text) return { payload: null, malformed: true, readFailed: false };
    try {
      const payload = jsonObject(JSON.parse(text));
      return { payload, malformed: payload === null, readFailed: false };
    } catch {
      return { payload: null, malformed: true, readFailed: false };
    }
  } catch {
    return { payload: null, malformed: true, readFailed: true };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function readAsyncQueryResponse(response: Response) {
  const httpStatus = response.status;
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return observeAsyncImageQuery(
      retryableImageHttpStatus(httpStatus) ? ASYNC_QUERY_RETRY : ASYNC_QUERY_UNKNOWN,
      { httpStatus },
    );
  }
  const { payload, readFailed } = await readAsyncJson(response);
  if (readFailed) return observeAsyncImageQuery(ASYNC_QUERY_RETRY, { httpStatus });
  if (!payload) return observeAsyncImageQuery(ASYNC_QUERY_UNKNOWN, { httpStatus });
  const code = payload.code;
  return typeof code === 'number' && Number.isSafeInteger(code) && code >= 0
    ? { payload, httpStatus, upstreamCode: code }
    : { payload, httpStatus };
}

export async function readAsyncQueryImages(
  values: unknown,
  requestedCount: number,
  upstreamTaskId: string,
  download: typeof withPublicHttps,
  signal: AbortSignal,
  resultMode: ImageResultMode,
): Promise<AsyncImageQuery> {
  if (!Array.isArray(values) || values.length === 0 || values.length > requestedCount)
    return ASYNC_QUERY_UNKNOWN;
  const urls: URL[] = [];
  for (const value of values) {
    const url = safeResultUrl(jsonObject(value)?.url);
    if (!url) return ASYNC_QUERY_UNKNOWN;
    urls.push(url);
  }
  const images: (ImageResult | null)[] = [];
  try {
    for (const url of urls)
      images.push(await downloadPublicImage(url, download, signal, resultMode, true));
  } catch {
    return ASYNC_QUERY_RETRY;
  }
  return images.some((image) => image !== null)
    ? { state: 'returned', upstreamTaskId, images }
    : ASYNC_QUERY_UNKNOWN;
}

export async function readSyncJsonPayload(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('IMAGE_BODY_MISSING');
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > SYNC_JSON_BODY_LIMIT) throw new Error('IMAGE_BODY_TOO_LARGE');
      chunks.push(part.value);
    }
    const parsed = jsonObject(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (!parsed) throw new Error('IMAGE_BODY_INVALID');
    return parsed;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function extractRequestId(
  response: Response,
  apiKey: string,
  observation: ImageObservation,
): void {
  const requestId = response.headers.get('x-request-id');
  if (requestId && /^[A-Za-z0-9._:-]{1,128}$/.test(requestId) && !requestId.includes(apiKey))
    observation.requestId = requestId;
}

export function extractUsage(
  payload: Record<string, unknown>,
  primaryField:
    readonly ['generated_images', 'generatedImages'] | readonly ['input_tokens', 'inputTokens'],
  observation: ImageObservation,
): void {
  const usage = jsonObject(payload.usage);
  if (!usage) return;
  const fields = [
    primaryField,
    ['output_tokens', 'outputTokens'],
    ['total_tokens', 'totalTokens'],
  ] as const;
  for (const [field, target] of fields) {
    const value = usage[field];
    if (Number.isSafeInteger(value) && Number(value) >= 0) observation[target] = Number(value);
  }
}

function rejectedImageHttpCode(status: number, payload: Record<string, unknown> | null) {
  if (status === 401 || status === 403) return 'IMAGE_AUTH';
  if (status === 429) return 'IMAGE_LIMITED';
  if (status === 400 || status === 422) return 'IMAGE_REJECTED';
  if (status === 404) {
    const error = jsonObject(payload?.error);
    if (
      error?.code === 'model_not_found' ||
      (typeof error?.message === 'string' &&
        /模型.*不存在|model.*not\s+found|does\s+not\s+exist/i.test(error.message))
    )
      return 'IMAGE_MODEL_NOT_FOUND';
  }
}

export async function rejectSyncHttp(
  response: Response,
  observation: ImageObservation,
  apiKey: string,
  signal: AbortSignal,
): Promise<ImageSubmission> {
  const observed = Object.keys(observation).length ? { observation } : {};
  const statusCode = rejectedImageHttpCode(response.status, null);
  if (statusCode || response.status === 404) {
    const payload = await readBoundedErrorJson(response, signal);
    const code = statusCode ?? rejectedImageHttpCode(response.status, payload);
    if (code) {
      const publicMessage = extractUpstreamErrorMessage(payload, [apiKey]);
      return { state: 'rejected', code, ...(publicMessage && { publicMessage }), ...observed };
    }
  } else await response.body?.cancel().catch(() => {});
  return { state: 'unknown', code: 'IMAGE_SUBMISSION_UNKNOWN', ...observed };
}

function asyncResponsePaths(payload: Record<string, unknown> | null): AsyncImageObservationPath[] {
  if (!payload) return [];
  const paths: AsyncImageObservationPath[] = [];
  for (const key of Object.keys(payload)) {
    const path: AsyncImageObservationPath = ASYNC_OBSERVATION_PATHS.includes(
      key as AsyncImageObservationPath,
    )
      ? (key as AsyncImageObservationPath)
      : 'other';
    if (!paths.includes(path)) paths.push(path);
  }
  return paths;
}

export function asyncResponseObservation(
  response: Response,
  payload: Record<string, unknown> | null,
  taskIdPresent: boolean,
  errorCategory: AsyncImageErrorCategory,
): AsyncImageObservation {
  return {
    statusCode: response.status,
    requestIdPresent: response.headers.has('x-request-id'),
    responsePaths: asyncResponsePaths(payload),
    taskIdPresent,
    errorCategory,
  };
}

export function rejectAsyncSubmissionHttp(
  response: Response,
  payload: Record<string, unknown> | null,
  apiKey: string,
): AsyncImageSubmission {
  const code = rejectedImageHttpCode(response.status, payload);
  const errorCategory: AsyncImageErrorCategory =
    code === 'IMAGE_AUTH'
      ? 'auth'
      : code === 'IMAGE_LIMITED'
        ? 'rate_limit'
        : code
          ? 'rejected'
          : 'upstream';
  const observation = asyncResponseObservation(response, payload, false, errorCategory);
  if (code) {
    const publicMessage = extractUpstreamErrorMessage(payload, [apiKey]);
    return { state: 'rejected', code, ...(publicMessage && { publicMessage }), observation };
  }
  return { state: 'unknown', code: 'IMAGE_SUBMISSION_UNKNOWN', observation };
}

export function sanitizeAsyncObservation(value: unknown): AsyncImageObservation | undefined {
  const input = jsonObject(value);
  if (!input) return undefined;
  const result: AsyncImageObservation = {};
  if (
    typeof input.statusCode === 'number' &&
    Number.isSafeInteger(input.statusCode) &&
    input.statusCode >= 100 &&
    input.statusCode <= 599
  )
    result.statusCode = input.statusCode;
  if (typeof input.requestIdPresent === 'boolean') result.requestIdPresent = input.requestIdPresent;
  if (Array.isArray(input.responsePaths)) {
    const paths: AsyncImageObservationPath[] = [];
    for (const item of input.responsePaths) {
      if (
        typeof item === 'string' &&
        ASYNC_OBSERVATION_PATHS.includes(item as AsyncImageObservationPath)
      ) {
        const path = item as AsyncImageObservationPath;
        if (!paths.includes(path)) paths.push(path);
      }
      if (paths.length === ASYNC_OBSERVATION_PATHS.length) break;
    }
    result.responsePaths = paths;
  }
  if (typeof input.taskIdPresent === 'boolean') result.taskIdPresent = input.taskIdPresent;
  if (
    typeof input.errorCategory === 'string' &&
    ASYNC_ERROR_CATEGORIES.includes(input.errorCategory as AsyncImageErrorCategory)
  )
    result.errorCategory = input.errorCategory as AsyncImageErrorCategory;
  return Object.keys(result).length ? result : undefined;
}
