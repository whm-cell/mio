/** A diagnostic must never turn a known refusal into a transport failure. */
export async function readBoundedErrorJson(
  response: Response,
  signal: AbortSignal | undefined,
  {
    maxBytes = 16_384,
    timeoutMs = 1_000,
    onPlainText,
  }: {
    maxBytes?: number;
    timeoutMs?: number;
    onPlainText?: (text: string) => void;
  } = {},
): Promise<Record<string, unknown> | null> {
  if (!response.body || response.body.locked) return null;
  const reader = response.body.getReader();
  const timeout = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  stop.addEventListener('abort', cancel, { once: true });
  try {
    stop.throwIfAborted();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) return null;
      if (value.byteLength) chunks.push(value);
    }
    stop.throwIfAborted();
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
    if (!raw.trimStart().startsWith('{')) {
      // Chat can classify plaintext context overflow, but only JSON can supply public text.
      onPlainText?.(raw);
      return null;
    }
    const value: unknown = JSON.parse(raw);
    return value as Record<string, unknown>;
  } catch {
    return null;
  } finally {
    stop.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

export function sanitizePublicMessage(
  raw: unknown,
  secrets: readonly string[],
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const text = raw
    .replace(/[\x00-\x08\x0e-\x1f\x7f-\x9f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (
    !text ||
    secrets.some((secret) => secret && (raw.includes(secret) || text.includes(secret))) ||
    /bearer\s+|<!doctype|<html\b/i.test(text) ||
    /(?:asset|group)-[0-9][a-z0-9_-]{7,}/i.test(text) ||
    /[?&](?:[\w-]+-)?(?:sign(?:ature)?|token)=/i.test(text) ||
    /data:[^;]+;base64,/i.test(text)
  )
    return undefined;
  const limit = 300;
  // Two UTF-16 units per code point plus one to detect truncation.
  const characters = Array.from(text.slice(0, limit * 2 + 1));
  return characters.length > limit ? characters.slice(0, limit).join('') + '…' : text;
}

export function extractUpstreamErrorMessage(
  payload: unknown,
  secrets: readonly string[],
  extraCandidates: readonly unknown[] = [],
): string | undefined {
  const value = payload as {
    error?: { message?: unknown };
    ResponseMetadata?: { Error?: { Message?: unknown } };
    base_resp?: { status_msg?: unknown };
    message?: unknown;
  } | null;
  const candidates = [
    ...extraCandidates,
    value?.error?.message,
    value?.ResponseMetadata?.Error?.Message,
    value?.base_resp?.status_msg,
    value?.message,
  ];
  const first = candidates.find((item) => typeof item === 'string' && item.trim());
  return sanitizePublicMessage(first, secrets);
}
