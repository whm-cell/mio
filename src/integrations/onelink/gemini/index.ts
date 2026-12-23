import {
  diagnoseImageReferenceBudget,
  diagnoseImageInputByRoute,
} from '../../../generations/image/contracts.ts';
import type { ImageInput, ImageRouteConfig } from '../../../generations/image/contracts.ts';
import type { ImageRequestTarget } from '../../outbound/image.ts';
import { sanitizePublicMessage } from '../../outbound/public-error.ts';
import {
  base64ImageResult,
  extractRequestId,
  extractUsage,
  jsonObject,
  matchesImageSignature,
  readSyncJsonPayload,
  rejectSyncHttp,
  validBase64,
} from '../shared/index.ts';
import type { ImageObservation, ImageResult, ImageSubmission, ReadImage } from '../shared/index.ts';

const invalid = { state: 'rejected', code: 'IMAGE_INPUT_INVALID' } as const;
const unknown = { state: 'unknown', code: 'IMAGE_SUBMISSION_UNKNOWN' } as const;
const rejected = { state: 'rejected', code: 'IMAGE_REJECTED' } as const;
const noImage = '模型未生成图片，请调整提示词后重试';
const blocked = new Map([
  ['SAFETY', '提示词未通过安全检查，请调整后重试'],
  ['IMAGE_SAFETY', '图片未通过安全检查，请调整提示词或参考图'],
  ['RECITATION', '生成内容与已有作品过于相似，请调整提示词'],
  ['IMAGE_RECITATION', '生成图片与已有作品过于相似，请调整提示词或参考图'],
  ['BLOCKLIST', '输入包含受限内容，请修改后重试'],
  ['PROHIBITED_CONTENT', '内容不符合生成要求，请调整提示词'],
  ['IMAGE_PROHIBITED_CONTENT', '图片不符合生成要求，请调整提示词或参考图'],
  ['SPII', '内容涉及敏感个人信息，请移除后重试'],
  ['NO_IMAGE', noImage],
]);

async function requestBody(
  route: ImageRouteConfig,
  input: ImageInput,
  signal: AbortSignal,
  read?: ReadImage,
): Promise<string | undefined> {
  const parts: Record<string, unknown>[] = [{ text: input.prompt }];
  for (const ref of input.images ?? (input.image ? [input.image] : [])) {
    if (!read) return;
    signal.throwIfAborted();
    const bytes = await read(ref, signal);
    if (bytes.byteLength !== ref.sizeBytes || !matchesImageSignature(bytes, ref.contentType))
      return;
    const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
    parts.push({ inlineData: { mimeType: ref.contentType, data } });
  }
  // 2.5 has one native resolution and does not accept an imageSize field.
  const imageSize =
    input.model === 'gemini-2.5-flash-image'
      ? undefined
      : (input.size ?? route.requestDefaults.defaultSize ?? undefined);
  const aspectRatio = input.aspect_ratio;
  return JSON.stringify({
    contents: [{ role: 'user', parts }],
    generationConfig: {
      responseModalities: ['TEXT', 'IMAGE'],
      ...(imageSize || aspectRatio ? { imageConfig: { aspectRatio, imageSize } } : {}),
    },
  });
}

function parseResult(
  payload: Record<string, unknown>,
  input: ImageInput,
  route: ImageRouteConfig,
  apiKey: string,
): ImageSubmission {
  const feedback = jsonObject(payload.promptFeedback);
  if (feedback?.blockReason) {
    const reason =
      typeof feedback.blockReason === 'string' ? blocked.get(feedback.blockReason) : undefined;
    const publicMessage = sanitizePublicMessage(feedback.blockReasonMessage, [apiKey]) ?? reason;
    return publicMessage ? { ...rejected, publicMessage } : rejected;
  }
  if (!Array.isArray(payload.candidates) || !payload.candidates.length) return unknown;
  let image: ImageResult | undefined;
  for (const raw of payload.candidates) {
    const candidate = jsonObject(raw);
    if (!candidate) return unknown;
    const reason =
      typeof candidate.finishReason === 'string' ? blocked.get(candidate.finishReason) : undefined;
    if (reason)
      return {
        ...rejected,
        publicMessage: sanitizePublicMessage(candidate.finishMessage, [apiKey]) ?? reason,
      };
    if (candidate.finishReason !== undefined && candidate.finishReason !== 'STOP') return unknown;
    const parts = jsonObject(candidate.content)?.parts;
    if (!Array.isArray(parts)) return unknown;
    for (const item of parts) {
      const part = jsonObject(item);
      if (!part || part.thought === true || part.inlineData === undefined) continue;
      // Do not publish internal reasoning images or silently truncate multiple final images.
      const inline = jsonObject(part.inlineData);
      const data = inline?.data;
      if (image || !validBase64(data) || data.includes(apiKey)) return unknown;
      image = base64ImageResult(data, input, route);
      if (!('base64' in image) || !image.format || inline?.mimeType !== 'image/' + image.format)
        return unknown;
    }
  }
  return image ? { state: 'returned', images: [image] } : { ...rejected, publicMessage: noImage };
}

export async function submitGeminiImage(
  route: ImageRouteConfig,
  input: ImageInput,
  apiKey: string,
  signal: AbortSignal,
  transport: typeof fetch,
  target: ImageRequestTarget,
  read?: ReadImage,
): Promise<ImageSubmission> {
  const url = target.submitUrl(route.submitPath, input.model);
  if (
    !url ||
    diagnoseImageInputByRoute(input, route) !== null ||
    diagnoseImageReferenceBudget(input) !== null
  )
    return invalid;
  const body = await requestBody(route, input, signal, read).catch(() => undefined);
  if (!body || signal.aborted) return invalid;
  const observation: ImageObservation = {};
  try {
    const response = await transport(url, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: target.headers(apiKey, 'application/json'),
      body,
    });
    extractRequestId(response, apiKey, observation);
    if (!response.ok) return await rejectSyncHttp(response, observation, apiKey, signal);
    const payload = await readSyncJsonPayload(response);
    const usage = jsonObject(payload.usageMetadata);
    if (usage)
      extractUsage(
        {
          usage: {
            input_tokens: usage.promptTokenCount,
            output_tokens: usage.candidatesTokenCount,
            total_tokens: usage.totalTokenCount,
          },
        },
        ['input_tokens', 'inputTokens'],
        observation,
      );
    return { ...parseResult(payload, input, route, apiKey), observation };
  } catch {
    return { ...unknown, observation };
  }
}
