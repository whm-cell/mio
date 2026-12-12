import { isCustomVideoProtocolModelId } from '../../../generations/video/driver-capabilities.ts';

export const ONELINK_ORIGIN = 'https://api.onelinkai.cloud';
const MAX_VIDEO_RESPONSE_BYTES = 1024 * 1024;
export const TASK_ID = /^(?!\.{1,2}$)(?!.*\.\.)[A-Za-z0-9._:-]{1,256}$/;

export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Return undefined for malformed payloads. Stream read errors reach the caller. */
export async function readJson(response: Response): Promise<Record<string, unknown> | undefined> {
  if (!response.body) return;
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_VIDEO_RESPONSE_BYTES)) {
    void response.body.cancel().catch(() => {});
    return;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.byteLength;
      if (size > MAX_VIDEO_RESPONSE_BYTES) return;
      chunks.push(result.value);
    }
    try {
      const value: unknown = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
      );
      if (value && typeof value === 'object' && !Array.isArray(value))
        return value as Record<string, unknown>;
    } catch {
      return;
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function parseVideoMediaUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || value.length > 8192) return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash)
      return url;
  } catch {
    return;
  }
}

/** A Veo operation remains a scoped path; arbitrary URLs never become authenticated requests. */
export function operationPath(
  name: unknown,
  providerKind: 'onelink' | 'custom' = 'onelink',
): string | undefined {
  if (typeof name !== 'string' || name.length > 768) return;
  const value = name.replace(/^\//, '').replace(/^v1beta\//, '');
  if (providerKind === 'custom') {
    const match = /^(?:models\/(.+)\/)?operations\/([^/]+)$/.exec(value);
    if (!match) return;
    const [, encodedModel, operation] = match;
    if (!operation || !TASK_ID.test(operation)) return;
    if (encodedModel !== undefined) {
      let model: string;
      try {
        model = decodeURIComponent(encodedModel);
      } catch {
        return;
      }
      if (!isCustomVideoProtocolModelId(model) || model.includes('//') || /[\\?#]/.test(model))
        return;
    }
    return '/' + value;
  }
  if (
    !/^(?:operations\/[A-Za-z0-9._:-]+|models\/[A-Za-z0-9._:-]+\/operations\/[A-Za-z0-9._:-]+)$/.test(
      value,
    )
  )
    return;
  return '/v1beta/' + value;
}
