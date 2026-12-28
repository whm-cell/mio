import {
  IMAGE_MAX_MASKED_RESULTS,
  resolveImageWireSize,
} from '../../../generations/image/contracts.ts';
import type {
  ImageInput,
  ImageProviderKind,
  ImageRouteConfig,
} from '../../../generations/image/contracts.ts';
import { createImageRequestTarget } from '../../outbound/image.ts';
import { ONELINK_ORIGIN } from '../models.ts';
import { withPublicHttps } from '../../outbound/http.ts';
import {
  base64ImageResult,
  downloadResultImage,
  extractRequestId,
  extractUsage,
  imageExtension,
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

const OPENAI_IMAGE_OPTIONAL_FIELDS = [
  'n',
  'background',
  'moderation',
  'quality',
  'size',
  'output_format',
  'output_compression',
  'user',
] as const;

async function buildOpenAiEditFormData(
  route: ImageRouteConfig,
  input: ImageInput,
  operation: string,
  providerKind: ImageProviderKind,
  bounded: AbortSignal,
  read?: ReadImage,
): Promise<FormData | null> {
  const refs = input.images ?? (input.image ? [input.image] : []);
  if (!refs.length) return null;
  const form = new FormData();
  form.set('model', input.model);
  form.set('prompt', input.prompt);
  if (input.input_fidelity !== undefined) form.set('input_fidelity', input.input_fidelity);
  if (providerKind === 'onelink') form.set('response_format', 'b64_json');
  const imageField = refs.length === 1 ? 'image' : 'image[]';
  for (const ref of refs) {
    const source = await read?.(ref, bounded);
    if (!source) return null;
    const sourceBytes = Uint8Array.from(source);
    form.append(
      imageField,
      new Blob([sourceBytes.buffer as ArrayBuffer], { type: ref.contentType }),
      `image.${imageExtension(ref.contentType)}`,
    );
  }
  if (operation === 'outpaint' && input.geometry)
    form.set('geometry', JSON.stringify(input.geometry));
  if (input.mask) {
    const mask = await read?.(input.mask, bounded);
    if (!mask) return null;
    const maskBytes = Uint8Array.from(mask);
    form.append(
      'mask',
      new Blob([maskBytes.buffer as ArrayBuffer], { type: input.mask.contentType }),
      'mask.png',
    );
  }
  const wire = resolveImageWireSize(route, input);
  for (const key of OPENAI_IMAGE_OPTIONAL_FIELDS) {
    const value = key === 'size' ? wire.size : input[key];
    if (value !== undefined) form.set(key, String(value));
  }
  return form;
}

export async function submitOpenAiImage(
  route: ImageRouteConfig,
  operation: string,
  input: ImageInput,
  apiKey: string,
  bounded: AbortSignal,
  transport: typeof fetch,
  read?: ReadImage,
  download: typeof withPublicHttps = withPublicHttps,
  resultMode: ImageResultMode = 'buffer',
  target = createImageRequestTarget('openai-images', ONELINK_ORIGIN),
): Promise<ImageSubmission> {
  const observation: ImageObservation = {};
  const observed = () => (Object.keys(observation).length ? { observation } : {});
  const edit = operation === 'edit' || operation === 'outpaint';
  const maskedEdit = operation === 'edit' && input.mask !== undefined;
  // A ready job frozen before the response cap may still request more results.
  if (maskedEdit && (input.n ?? 1) > IMAGE_MAX_MASKED_RESULTS)
    return { state: 'rejected', code: 'IMAGE_INPUT_INVALID' };
  const endpoint = target.submitUrl(edit ? route.editPath : route.submitPath);
  if (!endpoint) return { state: 'rejected', code: 'IMAGE_INPUT_INVALID' };
  let headers: HeadersInit;
  let body: BodyInit;
  try {
    if (edit) {
      const form = await buildOpenAiEditFormData(
        route,
        input,
        operation,
        target.providerKind,
        bounded,
        read,
      );
      if (!form) return { state: 'rejected', code: 'IMAGE_INPUT_INVALID' };
      body = form;
      headers = target.headers(apiKey);
    } else {
      headers = target.headers(apiKey, 'application/json');
      const wire = resolveImageWireSize(route, input);
      const payload: Record<string, string | number> = { model: input.model, prompt: input.prompt };
      for (const key of OPENAI_IMAGE_OPTIONAL_FIELDS) {
        const value = key === 'size' ? wire.size : input[key];
        if (value !== undefined) payload[key] = value;
      }
      if (wire.sendAspectRatio && input.aspect_ratio !== undefined) {
        payload.aspect_ratio = input.aspect_ratio;
      }
      body = JSON.stringify(payload);
    }
  } catch {
    return { state: 'rejected', code: 'IMAGE_INPUT_INVALID' };
  }
  try {
    const response = await transport(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: bounded,
      headers,
      body,
    });
    extractRequestId(response, apiKey, observation);
    if (!response.ok) return await rejectSyncHttp(response, observation, apiKey, bounded);
    const payload = await readSyncJsonPayload(response);
    if (
      !Array.isArray(payload.data) ||
      (maskedEdit
        ? payload.data.length < 1 || payload.data.length > IMAGE_MAX_MASKED_RESULTS
        : payload.data.length > (input.n ?? 1))
    )
      throw new Error('IMAGE_DATA_INVALID');
    const images: (ImageResult | null)[] = [];
    for (const raw of payload.data) {
      const item = jsonObject(raw);
      if (item && validBase64(item.b64_json) && !item.b64_json.includes(apiKey))
        images.push(
          target.providerKind === 'custom'
            ? base64ImageResult(item.b64_json, input, route)
            : { base64: item.b64_json },
        );
      else if (typeof item?.url === 'string')
        images.push(await downloadResultImage(item.url, download, bounded, resultMode));
      else images.push(null);
    }
    extractUsage(payload, ['input_tokens', 'inputTokens'], observation);
    return { state: 'returned', images, ...observed() };
  } catch {
    return { state: 'unknown', code: 'IMAGE_SUBMISSION_UNKNOWN', ...observed() };
  }
}
