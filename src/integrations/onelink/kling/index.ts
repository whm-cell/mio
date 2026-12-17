import sharp from 'sharp';
import { KLING_EXPAND_PATHS } from '../../../generations/image/contracts.ts';
import type { ImageGeometry, ImageRouteConfig } from '../../../generations/image/contracts.ts';
import { ASYNC_TASK_ID, createImageRequestTarget } from '../../outbound/image.ts';
import { ONELINK_ORIGIN } from '../models.ts';
import { withPublicHttps } from '../../outbound/http.ts';
import { sanitizePublicMessage } from '../../outbound/public-error.ts';
import {
  ASYNC_QUERY_FAILED,
  ASYNC_QUERY_RETRY,
  ASYNC_QUERY_UNKNOWN,
  asyncResponseObservation,
  jsonObject,
  observeAsyncImageQuery,
  readAsyncJson,
  readAsyncQueryImages,
  readAsyncQueryResponse,
  rejectAsyncSubmissionHttp,
} from '../shared/index.ts';
import type {
  AsyncImageErrorCategory,
  AsyncImageTransport,
  ImageResultMode,
  ReadImage,
} from '../shared/index.ts';

const KLING_IN_FLIGHT_STATUSES = new Set([
  'created',
  'not_start',
  'submitted',
  'queued',
  'queueing',
  'in_progress',
  'processing',
  'running',
]);
const KLING_FAILED_STATUSES = new Set(['failed', 'cancelled', 'canceled']);
const KLING_COMPLETED_STATUSES = new Set(['succeed', 'success']);

function normalizeKlingTaskStatus(raw: unknown): string {
  if (typeof raw !== 'string' || !/^[A-Za-z_]+$/.test(raw)) return '';
  if (raw !== raw.toLowerCase() && raw !== raw.toUpperCase()) return '';
  return raw.toLowerCase();
}

async function klingExpansionRatios(bytes: Buffer, geometry: ImageGeometry) {
  let dimensions;
  try {
    const metadata = await sharp(bytes).metadata();
    dimensions = metadata.autoOrient ?? metadata;
  } catch {
    return null;
  }
  const { width, height } = dimensions;
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0)
    return null;
  const ratios = {
    up_expansion_ratio: geometry.top / height,
    down_expansion_ratio: geometry.bottom / height,
    left_expansion_ratio: geometry.left / width,
    right_expansion_ratio: geometry.right / width,
  };
  const edges = Object.values(ratios);
  if (
    !edges.some((ratio) => ratio > 0) ||
    edges.some((ratio) => !Number.isFinite(ratio) || ratio < 0 || ratio > 2)
  )
    return null;
  // Compare pixel areas so fractional ratios do not round an exact boundary above the limit.
  if (
    (width + geometry.left + geometry.right) * (height + geometry.top + geometry.bottom) >
    3 * width * height
  )
    return null;
  return ratios;
}

export function createRoutedKlingImageProtocol(
  route: ImageRouteConfig,
  transport: typeof fetch = fetch,
  readImage?: ReadImage,
  download: typeof withPublicHttps = withPublicHttps,
  resultMode: ImageResultMode = 'buffer',
  target = createImageRequestTarget('kling-images', ONELINK_ORIGIN),
): AsyncImageTransport {
  return {
    async submit(input, apiKey, signal) {
      const endpoint = target.submitUrl(route.submitPath);
      const refs = input.images ?? (input.image ? [input.image] : []);
      const refFormat = route.requestDefaults.referenceFormat ?? null;
      const expands = route.submitPath === KLING_EXPAND_PATHS[target.providerKind].submitPath;
      if (
        !endpoint ||
        input.async !== true ||
        !apiKey ||
        /[\r\n]/.test(apiKey) ||
        (expands && (input.operation !== 'outpaint' || refs.length !== 1 || !input.geometry)) ||
        (refs.length > 0 &&
          (!readImage ||
            (refFormat !== 'image' && refFormat !== 'image_list') ||
            (refFormat === 'image' && refs.length > 1)))
      )
        return { state: 'rejected', code: 'IMAGE_INPUT_INVALID' };
      try {
        const body: Record<string, unknown> = {
          model_name: input.model,
          prompt: input.prompt,
          n: input.n ?? 1,
        };
        if (expands) {
          const bytes = await readImage!(refs[0]!, signal);
          const image = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          const ratios = await klingExpansionRatios(image, input.geometry!);
          if (!ratios)
            return {
              state: 'rejected',
              code: 'IMAGE_INPUT_INVALID',
              publicMessage: '扩图尺寸或比例超出当前模型允许范围，请调整扩图边距',
            };
          Object.assign(body, { image: image.toString('base64') }, ratios);
        } else {
          const encodedRefs: string[] = [];
          for (const ref of refs) {
            const bytes = await readImage!(ref, signal);
            encodedRefs.push(
              Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
            );
          }
          if (input.aspect_ratio !== undefined) body.aspect_ratio = input.aspect_ratio;
          if (input.size !== undefined) body.resolution = input.size.toLowerCase();
          if (encodedRefs.length > 0) {
            if (refFormat === 'image_list') {
              body.image_list = encodedRefs.map((image) => ({ image }));
              body.prompt = input.prompt.replace(/参考图([1-9]\d*)/gu, (match, index: string) =>
                Number(index) <= encodedRefs.length ? `<<<image_${index}>>>` : match,
              );
            } else {
              body.image = encodedRefs[0];
            }
          }
        }
        const response = await transport(endpoint, {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: target.headers(apiKey, 'application/json'),
          body: JSON.stringify(body),
        });
        const parsed = await readAsyncJson(response, signal);
        const payload = parsed.payload;
        if (!response.ok) return rejectAsyncSubmissionHttp(response, payload, apiKey);
        const data = payload ? jsonObject(payload.data) : null;
        const rawTaskId = data?.task_id;
        const validTaskId = typeof rawTaskId === 'string' && ASYNC_TASK_ID.test(rawTaskId);
        const accepted = !parsed.malformed && payload?.code === 0 && validTaskId;
        const errorCategory: AsyncImageErrorCategory = parsed.malformed
          ? 'malformed_response'
          : payload?.code !== 0
            ? 'upstream'
            : accepted
              ? 'none'
              : rawTaskId !== undefined && rawTaskId !== null
                ? 'invalid_task_id'
                : 'missing_task_id';
        const observation = asyncResponseObservation(response, payload, accepted, errorCategory);
        return accepted
          ? { state: 'submitted', upstreamTaskId: rawTaskId, observation }
          : { state: 'unknown', code: 'IMAGE_SUBMISSION_UNKNOWN', observation };
      } catch {
        return {
          state: 'unknown',
          code: 'IMAGE_SUBMISSION_UNKNOWN',
          observation: { errorCategory: signal.aborted ? 'aborted' : 'transport' },
        };
      }
    },
    async query(input, apiKey, upstreamTaskId, _queryAttempt, signal) {
      const endpoint = target.queryUrl(route.queryPathTemplate, upstreamTaskId);
      if (!endpoint) return observeAsyncImageQuery(ASYNC_QUERY_UNKNOWN);
      try {
        const response = await transport(endpoint, {
          method: 'GET',
          redirect: 'error',
          signal,
          headers: target.headers(apiKey),
        });
        const result = await readAsyncQueryResponse(response);
        if ('state' in result) return result;
        const { payload, ...diagnostics } = result;
        const data = jsonObject(payload.data);
        if (
          payload.code !== 0 ||
          !data ||
          data.task_id !== upstreamTaskId ||
          ('task_id' in payload && payload.task_id !== upstreamTaskId)
        )
          return observeAsyncImageQuery(ASYNC_QUERY_UNKNOWN, diagnostics);
        const status = normalizeKlingTaskStatus(data.task_status);
        if (KLING_IN_FLIGHT_STATUSES.has(status))
          return observeAsyncImageQuery({ state: 'processing', upstreamTaskId }, diagnostics);
        if (KLING_FAILED_STATUSES.has(status)) {
          const publicMessage = sanitizePublicMessage(data.task_status_msg, [apiKey]);
          return observeAsyncImageQuery(
            { ...ASYNC_QUERY_FAILED, ...(publicMessage && { publicMessage }) },
            diagnostics,
          );
        }
        if (!KLING_COMPLETED_STATUSES.has(status))
          return observeAsyncImageQuery(ASYNC_QUERY_UNKNOWN, diagnostics);
        const outcome = await readAsyncQueryImages(
          jsonObject(data.task_result)?.images,
          input.n ?? 1,
          upstreamTaskId,
          download,
          signal,
          resultMode,
        );
        return observeAsyncImageQuery(outcome, diagnostics);
      } catch {
        return observeAsyncImageQuery(ASYNC_QUERY_RETRY);
      }
    },
  };
}
