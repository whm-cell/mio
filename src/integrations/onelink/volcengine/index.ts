import { resolveImageWireSize } from '../../../generations/image/contracts.ts';
import type { ImageInput, ImageRouteConfig } from '../../../generations/image/contracts.ts';
import { createImageRequestTarget } from '../../outbound/image.ts';
import { ONELINK_ORIGIN } from '../models.ts';
import { withPublicHttps } from '../../outbound/http.ts';
import {
  base64ImageResult,
  dataUrlFromBytes,
  downloadResultImage,
  extractRequestId,
  extractUsage,
  jsonObject,
  readSyncJsonPayload,
  rejectSyncHttp,
  validBase64,
} from '../shared/index.ts';
import type {
  ImageObservation,
  ImageResult,
  ImageResultMode,
  ImageSubmission,
  ReadImage,
} from '../shared/index.ts';

const MAX_CONCURRENT_ARK_REQUESTS = 4;
const UNKNOWN_SUBMISSION = { state: 'unknown', code: 'IMAGE_SUBMISSION_UNKNOWN' } as const;

async function encodeReferenceImages(
  input: ImageInput,
  bounded: AbortSignal,
  read?: ReadImage,
): Promise<string[] | null> {
  const refs = input.images ?? (input.image ? [input.image] : []);
  if (!refs.length) return [];
  if (!read) return null;
  const encoded: string[] = [];
  for (const ref of refs) {
    const bytes = await read(ref, bounded);
    encoded.push(dataUrlFromBytes(bytes, ref.contentType));
  }
  return encoded;
}

export async function submitVolcengineImage(
  route: ImageRouteConfig,
  operation: string,
  input: ImageInput,
  apiKey: string,
  bounded: AbortSignal,
  transport: typeof fetch,
  read?: ReadImage,
  download: typeof withPublicHttps = withPublicHttps,
  resultMode: ImageResultMode = 'buffer',
  target = createImageRequestTarget('volcengine-ark-images', ONELINK_ORIGIN),
): Promise<ImageSubmission> {
  if (!route.paramSpec.supportedOperations.includes(operation as 'generate' | 'edit' | 'outpaint'))
    return { state: 'rejected', code: 'IMAGE_INPUT_INVALID' };
  const endpoint = target.submitUrl(route.submitPath);
  if (!endpoint) return { state: 'rejected', code: 'IMAGE_INPUT_INVALID' };
  const refs = await encodeReferenceImages(input, bounded, read).catch(() => null);
  if (!refs)
    return bounded.aborted
      ? UNKNOWN_SUBMISSION
      : { state: 'rejected', code: 'IMAGE_INPUT_INVALID' };
  const watermark = route.effectiveWatermark ?? route.requestDefaults.watermark;
  const body = JSON.stringify({
    model: input.model,
    prompt: input.prompt,
    size: resolveImageWireSize(route, input).size ?? route.requestDefaults.defaultSize ?? undefined,
    response_format: route.requestDefaults.responseFormat ?? 'b64_json',
    ...(refs.length ? { image: refs.length === 1 ? refs[0] : refs } : {}),
    output_format: input.output_format,
    ...(typeof watermark === 'boolean' ? { watermark } : {}),
  });

  const submitOne = async (): Promise<ImageSubmission> => {
    const observation: ImageObservation = {};
    let payload: Record<string, unknown>;
    try {
      const response = await transport(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: bounded,
        headers: target.headers(apiKey, 'application/json'),
        body,
      });
      extractRequestId(response, apiKey, observation);
      if (!response.ok) return await rejectSyncHttp(response, observation);
      payload = await readSyncJsonPayload(response);
    } catch {
      return { ...UNKNOWN_SUBMISSION, observation };
    }
    extractUsage(payload, ['generated_images', 'generatedImages'], observation);
    if (!Array.isArray(payload.data) || payload.data.length > 1)
      return { ...UNKNOWN_SUBMISSION, observation };
    const item = jsonObject(payload.data[0]);
    let image: ImageResult | null = null;
    if (validBase64(item?.b64_json) && !item.b64_json.includes(apiKey)) {
      image = base64ImageResult(item.b64_json, input, route);
    } else if (typeof item?.url === 'string') {
      try {
        image = await downloadResultImage(item.url, download, bounded, resultMode);
      } catch {
        return { ...UNKNOWN_SUBMISSION, observation };
      }
    }
    return { state: 'returned', images: [image], observation };
  };

  const requestedCount = input.n ?? 1;
  // Unsent slots stay unknown on cancellation, even if every dispatched POST was rejected.
  const slots = Array<ImageSubmission>(requestedCount).fill(UNKNOWN_SUBMISSION);
  let next = 0;
  const worker = async () => {
    while (next < requestedCount && !bounded.aborted) {
      const index = next++;
      slots[index] = await submitOne();
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(requestedCount, MAX_CONCURRENT_ARK_REQUESTS) }, worker),
  );
  return aggregateSubmissions(slots);
}

function aggregateSubmissions(slots: ImageSubmission[]): ImageSubmission {
  const observation: ImageObservation = {};
  for (const slot of slots) {
    const usage = slot.observation;
    if (!usage) continue;
    if (usage.requestId) observation.requestId ??= usage.requestId;
    for (const field of ['generatedImages', 'outputTokens', 'totalTokens'] as const) {
      const value = usage[field];
      if (value !== undefined) observation[field] = (observation[field] ?? 0) + value;
    }
  }
  const observed = Object.keys(observation).length ? { observation } : {};
  const images = slots.map((slot) => (slot.state === 'returned' ? (slot.images[0] ?? null) : null));
  if (!images.some((image) => image !== null)) {
    if (slots.some((slot) => slot.state === 'unknown'))
      return { ...UNKNOWN_SUBMISSION, ...observed };
    const rejected = slots.find((slot) => slot.state === 'rejected');
    if (rejected) return { state: 'rejected', code: rejected.code, ...observed };
  }
  return { state: 'returned', images, ...observed };
}
