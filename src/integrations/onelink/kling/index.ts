import type { ImageRouteConfig } from '../../../generations/image/contracts.ts';
import { withPublicHttps } from '../public-https.ts';
import {
  ASYNC_QUERY_FAILED,
  ASYNC_QUERY_RETRY,
  ASYNC_QUERY_UNKNOWN,
  ASYNC_TASK_ID,
  asyncResponseObservation,
  joinOneLinkPath,
  jsonObject,
  observeAsyncImageQuery,
  readAsyncJson,
  readAsyncQueryImages,
  readAsyncQueryResponse,
  rejectAsyncSubmissionHttp,
  substituteTaskId,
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

export function createRoutedKlingImageProtocol(
  route: ImageRouteConfig,
  transport: typeof fetch = fetch,
  readImage?: ReadImage,
  download: typeof withPublicHttps = withPublicHttps,
  resultMode: ImageResultMode = 'buffer',
): AsyncImageTransport {
  return {
    async submit(input, apiKey, signal) {
      const endpoint = joinOneLinkPath(route.submitPath, 'kling-images');
      const refs = input.images ?? (input.image ? [input.image] : []);
      const refFormat = route.requestDefaults.referenceFormat ?? null;
      if (
        !endpoint ||
        input.async !== true ||
        !apiKey ||
        /[\r\n]/.test(apiKey) ||
        (refs.length > 0 &&
          (!readImage ||
            (refFormat !== 'image' && refFormat !== 'image_list') ||
            (refFormat === 'image' && refs.length > 1)))
      )
        return { state: 'rejected', code: 'IMAGE_INPUT_INVALID' };
      try {
        const encodedRefs: string[] = [];
        for (const ref of refs) {
          const bytes = await readImage!(ref, signal);
          encodedRefs.push(
            Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
          );
        }
        const body: Record<string, unknown> = {
          model_name: input.model,
          prompt: input.prompt,
          n: input.n ?? 1,
        };
        if (input.aspect_ratio !== undefined) body.aspect_ratio = input.aspect_ratio;
        if (input.size !== undefined) body.resolution = input.size.toLowerCase();
        if (encodedRefs.length > 0) {
          if (refFormat === 'image_list') {
            body.image_list = encodedRefs.map((image) => ({ image }));
          } else {
            body.image = encodedRefs[0];
          }
        }
        const response = await transport(endpoint, {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const parsed = await readAsyncJson(response);
        const payload = parsed.payload;
        if (!response.ok) return rejectAsyncSubmissionHttp(response, payload);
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
      const endpoint = substituteTaskId(route.queryPathTemplate, upstreamTaskId, 'kling-images');
      if (!endpoint) return observeAsyncImageQuery(ASYNC_QUERY_UNKNOWN);
      try {
        const response = await transport(endpoint, {
          method: 'GET',
          redirect: 'error',
          signal,
          headers: { Authorization: `Bearer ${apiKey}` },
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
        if (KLING_FAILED_STATUSES.has(status))
          return observeAsyncImageQuery(ASYNC_QUERY_FAILED, diagnostics);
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
