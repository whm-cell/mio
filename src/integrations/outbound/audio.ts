import type { CustomProviderEndpoint } from '../../providers/contracts.ts';
import { VoiceError, VOICE_SOURCES } from '../../audio/voices/contracts.ts';
import type { CatalogVoice, VoiceSource } from '../../audio/voices/contracts.ts';
import { setCustomProviderAuth } from './auth.ts';

export function createAudioRequestTarget(fixedOrigin: string, endpoint?: CustomProviderEndpoint) {
  const baseUrl = endpoint?.baseUrl ?? fixedOrigin;
  const origin = new URL(baseUrl).origin;
  return {
    url(path: string): URL {
      const url = new URL(baseUrl + path);
      if (
        endpoint &&
        (url.origin !== origin ||
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          !path.startsWith('/') ||
          path.includes('..') ||
          path.includes('//'))
      )
        throw new Error('AUDIO_ROUTE_INVALID');
      return url;
    },
    headers(apiKey: string, contentType?: 'application/json'): HeadersInit {
      const headers = {
        accept: 'application/json',
        ...(contentType ? { 'content-type': contentType } : {}),
      };
      if (!endpoint) return { authorization: `Bearer ${apiKey}`, ...headers };
      const custom = new Headers(headers);
      setCustomProviderAuth(custom, endpoint.authMode, apiKey);
      return custom;
    },
  };
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function voice(value: unknown, source: VoiceSource, apiKey: string): CatalogVoice {
  if (!object(value)) throw new Error('VOICE_RESPONSE_INVALID');
  const { voice_id: upstreamId, voice_name: label } = value;
  if (label != null && typeof label !== 'string') throw new Error('VOICE_RESPONSE_INVALID');
  const name = typeof label === 'string' && label.trim() ? label.trim() : upstreamId;
  const descriptions: unknown = value.description ?? [];
  if (
    typeof upstreamId !== 'string' ||
    !upstreamId.isWellFormed() ||
    !upstreamId.trim() ||
    Buffer.byteLength(upstreamId) > 256 ||
    /[\x00-\x1f\x7f]/.test(upstreamId) ||
    typeof name !== 'string' ||
    !name.isWellFormed() ||
    !name.trim() ||
    /[\x00-\x1f\x7f]/.test(name) ||
    !Array.isArray(descriptions) ||
    descriptions.some((item) => typeof item !== 'string' || !item.isWellFormed())
  )
    throw new Error('VOICE_RESPONSE_INVALID');
  if ([upstreamId, name, ...descriptions].some((text) => text.includes(apiKey)))
    throw new Error('VOICE_RESPONSE_INVALID');
  return { upstreamId, source, name: Array.from(name.trim()).slice(0, 100).join(''), descriptions };
}

/** A single bounded protocol read; failed responses never become an empty catalog. */
export async function fetchMiniMaxVoices(
  endpoint: CustomProviderEndpoint,
  apiKey: string,
  voicesPath: string,
  signal: AbortSignal,
  transport: typeof fetch = fetch,
): Promise<CatalogVoice[]> {
  try {
    const target = createAudioRequestTarget(endpoint.baseUrl, endpoint);
    const response = await transport(target.url(voicesPath).href, {
      method: 'POST',
      redirect: 'error',
      headers: target.headers(apiKey, 'application/json'),
      body: JSON.stringify({ voice_type: 'all' }),
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new VoiceError(
        503,
        response.status >= 400 && response.status < 500
          ? 'VOICE_UPSTREAM_REJECTED'
          : 'VOICE_UPSTREAM_UNAVAILABLE',
      );
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error('VOICE_RESPONSE_INVALID');
    const chunks: Uint8Array[] = [];
    let size = 0;
    const abort = () => {
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      while (true) {
        signal.throwIfAborted();
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > 2 * 1024 * 1024) throw new Error('VOICE_RESPONSE_TOO_LARGE');
        chunks.push(part.value);
      }
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener('abort', abort);
      await reader.cancel().catch(() => {});
    }
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
    const value: unknown = JSON.parse(raw);
    if (
      raw.includes(apiKey) ||
      !object(value) ||
      !object(value.base_resp) ||
      !Number.isSafeInteger(value.base_resp.status_code)
    )
      throw new Error('VOICE_RESPONSE_INVALID');
    if (value.base_resp.status_code !== 0) throw new VoiceError(503, 'VOICE_UPSTREAM_REJECTED');
    const voices: CatalogVoice[] = [];
    let hasArray = false;
    for (const source of VOICE_SOURCES) {
      const entries = value[source === 'system' ? 'system_voice' : source];
      if (entries == null) continue;
      if (!Array.isArray(entries)) throw new Error('VOICE_RESPONSE_INVALID');
      hasArray = true;
      const ids = new Set<string>();
      for (const entry of entries) {
        const parsed = voice(entry, source, apiKey);
        if (ids.has(parsed.upstreamId)) throw new Error('VOICE_RESPONSE_INVALID');
        ids.add(parsed.upstreamId);
        voices.push(parsed);
      }
    }
    if (!hasArray) throw new Error('VOICE_RESPONSE_INVALID');
    return voices;
  } catch (error) {
    if (error instanceof VoiceError) throw error;
    throw new VoiceError(503, 'VOICE_UPSTREAM_UNAVAILABLE');
  }
}
