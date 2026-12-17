import type { CustomProviderEndpoint, VideoRouteConfig } from '../../../providers/contracts.ts';
import { GenerationError } from '../../../generations/errors.ts';
import { requireVideoParameters } from '../../../generations/video/business.ts';
import {
  defaultVideoGenerateAudio,
  KLING_AVATAR_PATH,
  isCustomVideoProtocolModelId,
  isVideoProtocolModelId,
} from '../../../generations/video/driver-capabilities.ts';
import { validateVideoRouteConfig } from '../../../providers/onelink/video-route.ts';
import type {
  VideoProtocol,
  VideoQueryResult,
  VideoQueryRetryCode,
  VideoSubmitResult,
} from '../../../generations/video/execution.ts';
import { VideoProtocolRouteInvalid } from '../../../generations/video/execution.ts';
import { isOnelinkMaterialAssetId } from '../materials.ts';
import { extractUpstreamErrorMessage, readBoundedErrorJson } from '../../outbound/public-error.ts';
import { createVideoRequestTarget } from '../../outbound/video.ts';
import { ONELINK_ORIGIN, operationPath, readJson, TASK_ID } from './shared.ts';
import { videoSubmission } from './payload.ts';
import { submissionTask, videoQueryResult } from './response.ts';

const KLING_QUERY_PATHS = new Set([
  '/kling/v1/videos/text2video',
  '/kling/v1/videos/image2video',
  '/kling/v1/videos/omni-video',
]);

function queryTarget(
  route: VideoRouteConfig,
  taskId: string,
  providerKind: 'onelink' | 'custom',
): { path: string; expectedId: string } | undefined {
  if (route.driver === 'veo-videos') {
    const path = operationPath(taskId, providerKind);
    return path ? { path, expectedId: path } : undefined;
  }
  if (route.driver === 'kling-videos') {
    try {
      const token: unknown = JSON.parse(taskId);
      if (!token || typeof token !== 'object' || Array.isArray(token)) return;
      const value = token as Record<string, unknown>;
      const allowedPaths =
        providerKind === 'custom'
          ? route.submitPath === '/videos/omni-video'
            ? ['/videos/omni-video']
            : ['/videos/text2video', '/videos/image2video']
          : route.submitPath === KLING_AVATAR_PATH
            ? [KLING_AVATAR_PATH]
            : [...KLING_QUERY_PATHS];
      if (
        Object.keys(value).length !== 2 ||
        typeof value.path !== 'string' ||
        !allowedPaths.includes(value.path) ||
        typeof value.id !== 'string' ||
        !TASK_ID.test(value.id)
      )
        return;
      return { path: value.path + '/' + encodeURIComponent(value.id), expectedId: value.id };
    } catch {
      return;
    }
  }
  if (!TASK_ID.test(taskId)) return;
  return {
    path: route.queryPathTemplate.replace('{task_id}', encodeURIComponent(taskId)),
    expectedId: taskId,
  };
}

async function rejection(response: Response, key: string, signal: AbortSignal) {
  const { status } = response;
  const code =
    status === 401 || status === 403
      ? 'VIDEO_AUTH'
      : status === 429
        ? 'VIDEO_LIMITED'
        : 'VIDEO_REJECTED';
  const publicMessage = extractUpstreamErrorMessage(await readBoundedErrorJson(response, signal), [
    key,
  ]);
  return { code, ...(publicMessage ? { publicMessage } : {}) };
}

/** One POST per durable intent. Polling retains the exact task and protocol context. */
export function createVideoProtocol(
  route: VideoRouteConfig,
  modelId: string,
  transport: typeof fetch = fetch,
  endpoint?: CustomProviderEndpoint,
): VideoProtocol {
  const validated = endpoint ? route : validateVideoRouteConfig({ ...route, editPath: null });
  const validModel = endpoint
    ? isCustomVideoProtocolModelId(modelId)
    : isVideoProtocolModelId(modelId);
  if (!validated || !validModel) throw new VideoProtocolRouteInvalid();
  const requestTarget = createVideoRequestTarget(ONELINK_ORIGIN, endpoint);
  const providerKind = requestTarget.providerKind;
  const audioDefault = defaultVideoGenerateAudio(validated.driver, modelId, providerKind);
  return {
    async submit(parameters, refs, key, signal, materials = []): Promise<VideoSubmitResult> {
      let submission;
      try {
        if (
          (endpoint && materials.length > 0) ||
          materials.some(({ upstreamAssetId }) => !isOnelinkMaterialAssetId(upstreamAssetId))
        )
          return { state: 'rejected', code: 'VIDEO_INPUT_INVALID' };
        const input = requireVideoParameters(
          parameters,
          validated,
          modelId,
          materials,
          audioDefault,
        );
        submission = videoSubmission(validated, modelId, input, refs, materials, providerKind);
      } catch (error) {
        const publicMessage = error instanceof GenerationError && error.publicMessage;
        return {
          state: 'rejected',
          code: 'VIDEO_INPUT_INVALID',
          ...(publicMessage ? { publicMessage } : {}),
        };
      }
      try {
        signal.throwIfAborted();
        const response = await transport(requestTarget.url(submission.path), {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: requestTarget.headers(key, 'application/json', submission.headers),
          body: JSON.stringify(submission.body),
        });
        if (!response.ok) {
          const { status } = response;
          // A custom gateway's 421 does not confirm rejection of the generation.
          const uncertain = status === 408 || (providerKind === 'custom' && status === 421);
          if (status >= 400 && status < 500 && !uncertain)
            return { state: 'rejected', ...(await rejection(response, key, signal)) };
          void response.body?.cancel().catch(() => {});
          return { state: 'unknown', code: 'VIDEO_SUBMISSION_UNKNOWN' };
        }
        const data = await readJson(response);
        const id = data && submissionTask(validated.driver, data, providerKind);
        if (!id) return { state: 'unknown', code: 'VIDEO_SUBMISSION_UNKNOWN' };
        const upstreamTaskId =
          validated.driver === 'kling-videos' ? JSON.stringify({ path: submission.path, id }) : id;
        return { state: 'submitted', upstreamTaskId };
      } catch {
        return { state: 'unknown', code: 'VIDEO_SUBMISSION_UNKNOWN' };
      }
    },
    async query(taskId, key, signal): Promise<VideoQueryResult> {
      const target = queryTarget(validated, taskId, providerKind);
      if (!target) return { state: 'failed', code: 'VIDEO_TASK_INVALID' };
      try {
        signal.throwIfAborted();
        const response = await transport(requestTarget.url(target.path), {
          method: 'GET',
          redirect: 'error',
          signal,
          headers: requestTarget.headers(key),
        });
        if (!response.ok) {
          const { status: httpStatus } = response;
          let code: VideoQueryRetryCode | undefined;
          if (httpStatus === 401 || httpStatus === 403) code = 'VIDEO_QUERY_AUTH';
          else if (httpStatus === 429) code = 'VIDEO_QUERY_RATE_LIMITED';
          else if (httpStatus === 408) code = 'VIDEO_QUERY_TIMEOUT';
          else if (httpStatus >= 500) code = 'VIDEO_QUERY_UPSTREAM_UNAVAILABLE';
          else if (httpStatus >= 400 && !(providerKind === 'custom' && httpStatus === 421))
            return { state: 'failed', httpStatus, ...(await rejection(response, key, signal)) };
          void response.body?.cancel().catch(() => {});
          return code
            ? { state: 'retry', code, httpStatus }
            : { state: 'failed', code: 'VIDEO_REJECTED', httpStatus };
        }
        const data = await readJson(response);
        if (!data) return { state: 'retry', code: 'VIDEO_QUERY_RESPONSE_INVALID' };
        const result = videoQueryResult(
          validated.driver,
          data,
          target.expectedId,
          response.status === 200 ? key : null,
          requestTarget.origin,
          providerKind,
        );
        // An echoed key can also match the logger's error-code alphabet.
        if ('upstreamErrorCode' in result && result.upstreamErrorCode?.includes(key))
          delete result.upstreamErrorCode;
        return result;
      } catch {
        const reason: unknown = signal.reason;
        if (reason instanceof DOMException && reason.name === 'TimeoutError')
          return { state: 'retry', code: 'VIDEO_QUERY_TIMEOUT' };
        signal.throwIfAborted();
        return { state: 'retry', code: 'VIDEO_QUERY_NETWORK_ERROR' };
      }
    },
  };
}
