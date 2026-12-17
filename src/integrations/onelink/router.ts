import {
  IMAGE_MAX_QUERIES,
  IMAGE_OPERATIONS,
  isImageDriver,
} from '../../generations/image/contracts.ts';
import type {
  ImageDriver,
  ImageInput,
  ImageOperation,
  ImageRouteConfig,
} from '../../generations/image/contracts.ts';
import type { CustomProviderEndpoint } from '../../providers/contracts.ts';
import { ASYNC_TASK_ID, createImageRequestTarget } from '../outbound/image.ts';
import { withPublicHttps } from '../outbound/http.ts';
import { submitGeminiImage } from './gemini/index.ts';
import { createRoutedKlingImageProtocol } from './kling/index.ts';
import { ONELINK_ORIGIN } from './models.ts';
import { submitOpenAiImage } from './openai/index.ts';
import {
  ASYNC_QUERY_FAILED,
  ASYNC_QUERY_RETRY,
  sanitizeAsyncObservation,
  validBase64,
} from './shared/index.ts';
import type {
  AsyncImageQuery,
  AsyncImageSubmission,
  AsyncImageTransport,
  ImageSubmission,
  ImageResultMode,
  ReadImage,
} from './shared/index.ts';
import { createRoutedViduImageProtocol } from './vidu/index.ts';
import { submitVolcengineImage } from './volcengine/index.ts';

function defaultRouteAsyncFactory(driver: ImageDriver) {
  switch (driver) {
    case 'vidu-images':
      return createRoutedViduImageProtocol;
    case 'kling-images':
      return createRoutedKlingImageProtocol;
    case 'openai-images':
    case 'gemini-images':
    case 'volcengine-ark-images':
      return undefined;
    default: {
      const exhaustive: never = driver;
      void exhaustive;
      return undefined;
    }
  }
}

export function hasDefaultRouteAsyncTransport(driver: ImageDriver): boolean {
  return defaultRouteAsyncFactory(driver) !== undefined;
}

export function defaultRouteAsyncTransport(
  route: ImageRouteConfig,
  transport: typeof fetch,
  readImage?: ReadImage,
  download: typeof withPublicHttps = withPublicHttps,
  resultMode: ImageResultMode = 'buffer',
  endpoint?: CustomProviderEndpoint,
): AsyncImageTransport | undefined {
  return defaultRouteAsyncFactory(route.driver)?.(
    route,
    transport,
    readImage,
    download,
    resultMode,
    createImageRequestTarget(route.driver, ONELINK_ORIGIN, endpoint),
  );
}

export function createRoutedImageProtocol(
  route: ImageRouteConfig,
  operation: string,
  transport: typeof fetch = fetch,
  readImage?: ReadImage,
  asyncTransport?: AsyncImageTransport,
  download: typeof withPublicHttps = withPublicHttps,
  resultMode: ImageResultMode = 'buffer',
  endpoint?: CustomProviderEndpoint,
) {
  if (!isImageDriver(route?.driver) || !IMAGE_OPERATIONS.includes(operation as ImageOperation))
    throw new Error('IMAGE_PROTOCOL_UNSUPPORTED');
  const target = createImageRequestTarget(route.driver, ONELINK_ORIGIN, endpoint);
  return {
    async submitAsync(
      input: ImageInput,
      apiKey: string,
      signal?: AbortSignal,
    ): Promise<AsyncImageSubmission> {
      if (
        input.async !== true ||
        (input.operation ?? 'generate') !== operation ||
        !apiKey ||
        /[\r\n]/.test(apiKey)
      )
        return { state: 'rejected', code: 'IMAGE_INPUT_INVALID' };
      if (!asyncTransport) return { state: 'rejected', code: 'IMAGE_HANDLER_UNAVAILABLE' };
      const bounded = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(180_000)])
        : AbortSignal.timeout(180_000);
      if (bounded.aborted)
        return {
          state: 'unknown',
          code: 'IMAGE_SUBMISSION_UNKNOWN',
          observation: { errorCategory: 'aborted' },
        };
      try {
        const result = await asyncTransport.submit(input, apiKey, bounded);
        const { observation: rawObservation, ...withoutObservation } = result;
        const observation = sanitizeAsyncObservation(rawObservation);
        const observed = observation ? { observation } : {};
        if (result.state === 'submitted' && !ASYNC_TASK_ID.test(result.upstreamTaskId))
          return { state: 'unknown', code: 'IMAGE_SUBMISSION_UNKNOWN', ...observed };
        return { ...withoutObservation, ...observed };
      } catch {
        return {
          state: 'unknown',
          code: 'IMAGE_SUBMISSION_UNKNOWN',
          observation: { errorCategory: 'transport' },
        };
      }
    },
    async queryAsync(
      input: ImageInput,
      apiKey: string,
      upstreamTaskId: string,
      queryAttempt: number,
      signal?: AbortSignal,
    ): Promise<AsyncImageQuery> {
      if (
        input.async !== true ||
        (input.operation ?? 'generate') !== operation ||
        !apiKey ||
        /[\r\n]/.test(apiKey) ||
        !asyncTransport ||
        !ASYNC_TASK_ID.test(upstreamTaskId) ||
        !Number.isSafeInteger(queryAttempt) ||
        queryAttempt < 1 ||
        queryAttempt > IMAGE_MAX_QUERIES
      )
        return ASYNC_QUERY_FAILED;
      const bounded = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(180_000)])
        : AbortSignal.timeout(180_000);
      if (bounded.aborted) return ASYNC_QUERY_RETRY;
      let result: AsyncImageQuery;
      try {
        result = await asyncTransport.query(input, apiKey, upstreamTaskId, queryAttempt, bounded);
      } catch {
        return ASYNC_QUERY_RETRY;
      }

      if (
        (result.state === 'processing' || result.state === 'returned') &&
        result.upstreamTaskId !== upstreamTaskId
      )
        return ASYNC_QUERY_FAILED;
      if (
        result.state === 'returned' &&
        (!Array.isArray(result.images) ||
          result.images.length > (input.n ?? 1) ||
          result.images.some(
            (image) =>
              image !== null &&
              (typeof image !== 'object' ||
                ('download' in image
                  ? typeof image.download !== 'function'
                  : !validBase64(image.base64) ||
                    (image.format !== undefined &&
                      !['png', 'jpeg', 'webp'].includes(String(image.format))))),
          ))
      )
        return ASYNC_QUERY_FAILED;
      return result;
    },
    async submit(
      input: ImageInput,
      apiKey: string,
      signal?: AbortSignal,
      read?: ReadImage,
    ): Promise<ImageSubmission> {
      if ((input.operation ?? 'generate') !== operation || !apiKey || /[\r\n]/.test(apiKey))
        return { state: 'rejected', code: 'IMAGE_INPUT_INVALID' };
      const deadline = AbortSignal.timeout(180_000);
      const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
      if (bounded.aborted) return { state: 'rejected', code: 'IMAGE_INPUT_INVALID' };
      switch (route.driver) {
        case 'gemini-images':
          return submitGeminiImage(
            route,
            input,
            apiKey,
            bounded,
            transport,
            target,
            read ?? readImage,
          );
        case 'openai-images':
          return submitOpenAiImage(
            route,
            operation,
            input,
            apiKey,
            bounded,
            transport,
            read ?? readImage,
            download,
            resultMode,
            target,
          );
        case 'volcengine-ark-images':
          return submitVolcengineImage(
            route,
            operation,
            input,
            apiKey,
            bounded,
            transport,
            read ?? readImage,
            download,
            resultMode,
            target,
          );
        case 'vidu-images':
        case 'kling-images':
          return { state: 'rejected', code: 'IMAGE_INPUT_INVALID' };
        default: {
          const exhaustive: never = route.driver;
          void exhaustive;
          return { state: 'rejected', code: 'IMAGE_INPUT_INVALID' };
        }
      }
    },
  };
}

export type {
  AsyncImageErrorCategory,
  AsyncImageObservation,
  AsyncImageObservationPath,
  AsyncImageQuery,
  AsyncImageSubmission,
  AsyncImageTransport,
  ImageObservation,
  ImageSubmission,
  ReadImage,
} from './shared/index.ts';
