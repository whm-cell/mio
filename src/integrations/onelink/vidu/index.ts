import type { ImageRouteConfig } from '../../../generations/image/contracts.ts';
import { ASYNC_TASK_ID, createImageRequestTarget } from '../../outbound/image.ts';
import { ONELINK_ORIGIN } from '../models.ts';
import { withPublicHttps } from '../../outbound/http.ts';
import { sanitizePublicMessage } from '../../outbound/public-error.ts';
import {
  ASYNC_QUERY_FAILED,
  ASYNC_QUERY_RETRY,
  ASYNC_QUERY_UNKNOWN,
  asyncResponseObservation,
  dataUrlFromBytes,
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

const VIDU_IN_FLIGHT_STATES = new Set(['created', 'queueing', 'queued', 'processing', 'running']);
const VIDU_FAILED_STATES = new Set(['failed', 'cancelled', 'canceled']);

export function createRoutedViduImageProtocol(
  route: ImageRouteConfig,
  transport: typeof fetch = fetch,
  readImage?: ReadImage,
  download: typeof withPublicHttps = withPublicHttps,
  resultMode: ImageResultMode = 'buffer',
  target = createImageRequestTarget('vidu-images', ONELINK_ORIGIN),
): AsyncImageTransport {
  return {
    async submit(input, apiKey, signal) {
      const refs = input.images ?? (input.image ? [input.image] : []);
      const endpoint = target.submitUrl(route.submitPath);
      if (!endpoint || input.async !== true || (refs.length > 0 && !readImage))
        return { state: 'rejected', code: 'IMAGE_INPUT_INVALID' };
      try {
        const images: string[] = [];
        for (const ref of refs) {
          const bytes = await readImage!(ref, signal);
          images.push(dataUrlFromBytes(bytes, ref.contentType));
        }
        const body: Record<string, unknown> = { model: input.model, prompt: input.prompt };
        if (images.length) body.images = images.length === 1 ? images[0] : images;
        if (input.size !== undefined) body.resolution = input.size;
        if (input.aspect_ratio !== undefined) body.aspect_ratio = input.aspect_ratio;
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
        const taskId = payload?.task_id;
        const taskIdPresent = typeof taskId === 'string' && ASYNC_TASK_ID.test(taskId);
        const errorCategory: AsyncImageErrorCategory = parsed.malformed
          ? 'malformed_response'
          : taskIdPresent
            ? 'none'
            : typeof taskId === 'string'
              ? 'invalid_task_id'
              : 'missing_task_id';
        const observation = asyncResponseObservation(
          response,
          payload,
          taskIdPresent,
          errorCategory,
        );
        return taskIdPresent
          ? { state: 'submitted', upstreamTaskId: taskId, observation }
          : { state: 'unknown', code: 'IMAGE_SUBMISSION_UNKNOWN', observation };
      } catch {
        return {
          state: 'unknown',
          code: 'IMAGE_SUBMISSION_UNKNOWN',
          observation: { errorCategory: 'transport' },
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
        const state = payload.state;
        if (
          ('code' in payload && payload.code !== 0) ||
          ('id' in payload && payload.id !== upstreamTaskId) ||
          ('task_id' in payload && payload.task_id !== upstreamTaskId) ||
          typeof state !== 'string'
        )
          return observeAsyncImageQuery(ASYNC_QUERY_UNKNOWN, diagnostics);
        if (VIDU_IN_FLIGHT_STATES.has(state))
          return observeAsyncImageQuery({ state: 'processing', upstreamTaskId }, diagnostics);
        if (VIDU_FAILED_STATES.has(state)) {
          const publicMessage = sanitizePublicMessage(payload.message, [apiKey]);
          return observeAsyncImageQuery(
            { ...ASYNC_QUERY_FAILED, ...(publicMessage && { publicMessage }) },
            diagnostics,
          );
        }
        if (state !== 'success') return observeAsyncImageQuery(ASYNC_QUERY_UNKNOWN, diagnostics);
        const outcome = await readAsyncQueryImages(
          payload.creations,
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
