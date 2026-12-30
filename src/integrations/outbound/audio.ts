import type { CustomProviderEndpoint } from '../../providers/contracts.ts';
import { VoiceError, VOICE_SOURCES } from '../../audio/voices/contracts.ts';
import type { CatalogVoice, VoiceSource } from '../../audio/voices/contracts.ts';
import { setCustomProviderAuth } from './auth.ts';
import { ONELINK_ORIGIN } from '../onelink/models.ts';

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

const SYSTEM_VOICES_PATH = '/minimax/v1/get_voice';
const SYSTEM_PAGE_SIZE = 200;
const SYSTEM_PAGE_LIMIT = 20;
const SYSTEM_PAGE_BYTES = 2 * 1024 * 1024;
const SYSTEM_PAGE_TIMEOUT_MS = 15_000;

export interface MiniMaxSystemVoicePage {
  voices: CatalogVoice[];
  hasMore: boolean;
  nextCursor: string | null;
}

async function readVoicePage(response: Response, signal: AbortSignal): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new VoiceError(503, 'VOICE_RESPONSE_INVALID');
  const chunks: Uint8Array[] = [];
  let size = 0;
  const abort = () => void reader.cancel().catch(() => {});
  signal.addEventListener('abort', abort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > SYSTEM_PAGE_BYTES) throw new VoiceError(503, 'VOICE_RESPONSE_TOO_LARGE');
      chunks.push(part.value);
    }
    signal.throwIfAborted();
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
  } finally {
    signal.removeEventListener('abort', abort);
    await reader.cancel().catch(() => {});
  }
}

function systemPageVoice(value: unknown, apiKey: string): CatalogVoice {
  if (!object(value)) throw new VoiceError(503, 'VOICE_RESPONSE_INVALID');
  const upstreamId = value.voice_id;
  const rawLabel = value.voice_name;
  const label =
    typeof rawLabel === 'string' && rawLabel.trim()
      ? rawLabel
      : typeof upstreamId === 'string'
        ? upstreamId
        : rawLabel;
  const rawDescription = value.description;
  const descriptions =
    rawDescription === undefined || rawDescription === null
      ? []
      : typeof rawDescription === 'string'
        ? [rawDescription]
        : Array.isArray(rawDescription)
          ? rawDescription
          : null;
  if (
    typeof upstreamId !== 'string' ||
    !upstreamId.isWellFormed() ||
    !upstreamId.trim() ||
    typeof label !== 'string' ||
    !label.isWellFormed() ||
    !label.trim() ||
    Buffer.byteLength(upstreamId) > 256 ||
    /[\x00-\x1f\x7f]/.test(upstreamId) ||
    /[\x00-\x1f\x7f]/.test(label) ||
    !descriptions ||
    descriptions.some(
      (item) =>
        typeof item !== 'string' ||
        !item.isWellFormed() ||
        /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(item),
    )
  )
    throw new VoiceError(503, 'VOICE_RESPONSE_INVALID');
  if ([upstreamId, label, ...descriptions].some((text) => text.includes(apiKey)))
    throw new VoiceError(503, 'VOICE_RESPONSE_INVALID');
  return {
    upstreamId,
    source: 'system',
    name: Array.from(label.trim()).slice(0, 100).join(''),
    descriptions: descriptions.map((text) => text.trim()).filter(Boolean),
  };
}

function readSystemPageEnvelope(value: unknown, apiKey: string): MiniMaxSystemVoicePage {
  if (
    !object(value) ||
    !object(value.base_resp) ||
    !Number.isSafeInteger(value.base_resp.status_code)
  )
    throw new VoiceError(503, 'VOICE_RESPONSE_INVALID');
  if (JSON.stringify(value).includes(apiKey)) throw new VoiceError(503, 'VOICE_RESPONSE_INVALID');
  if (value.base_resp.status_code !== 0) throw new VoiceError(503, 'VOICE_UPSTREAM_REJECTED');
  const entries = value.system_voice ?? value.system;
  if (!Array.isArray(entries)) throw new VoiceError(503, 'VOICE_RESPONSE_INVALID');
  const voices = entries.map((entry) => systemPageVoice(entry, apiKey));
  const ids = new Set<string>();
  for (const entry of voices) {
    if (ids.has(entry.upstreamId)) throw new VoiceError(503, 'VOICE_RESPONSE_INVALID');
    ids.add(entry.upstreamId);
  }
  if (typeof value.has_more !== 'boolean') throw new VoiceError(503, 'VOICE_RESPONSE_INVALID');
  const nextCursor = value.next_cursor;
  if (nextCursor !== undefined && nextCursor !== null && typeof nextCursor !== 'string')
    throw new VoiceError(503, 'VOICE_RESPONSE_INVALID');
  if (value.has_more && (!nextCursor || !nextCursor.trim()))
    throw new VoiceError(503, 'VOICE_RESPONSE_INVALID');
  return { voices, hasMore: value.has_more, nextCursor: nextCursor ?? null };
}

export async function fetchMiniMaxSystemVoicePage(
  apiKey: string,
  cursor: string | undefined,
  cancellation: AbortSignal,
  transport: typeof fetch = fetch,
  origin = ONELINK_ORIGIN,
): Promise<MiniMaxSystemVoicePage> {
  const timeout = AbortSignal.timeout(SYSTEM_PAGE_TIMEOUT_MS);
  const signal = AbortSignal.any([timeout, cancellation]);
  try {
    const target = createAudioRequestTarget(origin);
    const response = await transport(target.url(SYSTEM_VOICES_PATH).href, {
      method: 'POST',
      redirect: 'error',
      headers: target.headers(apiKey, 'application/json'),
      body: JSON.stringify({
        voice_type: 'system',
        page_size: SYSTEM_PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      }),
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
    return readSystemPageEnvelope(JSON.parse(await readVoicePage(response, signal)), apiKey);
  } catch (error) {
    if (error instanceof VoiceError) throw error;
    if (cancellation.aborted) throw error;
    throw new VoiceError(503, 'VOICE_UPSTREAM_UNAVAILABLE');
  }
}

export async function fetchMiniMaxSystemVoices(
  apiKey: string,
  cancellation: AbortSignal,
  transport: typeof fetch = fetch,
  origin = ONELINK_ORIGIN,
  beforePage?: (page: number) => Promise<void> | void,
): Promise<CatalogVoice[]> {
  const voices: CatalogVoice[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < SYSTEM_PAGE_LIMIT; page += 1) {
    cancellation.throwIfAborted();
    await beforePage?.(page);
    const result = await fetchMiniMaxSystemVoicePage(
      apiKey,
      cursor,
      cancellation,
      transport,
      origin,
    );
    voices.push(...result.voices);
    if (!result.hasMore) return voices;
    if (!result.nextCursor || seenCursors.has(result.nextCursor))
      throw new VoiceError(503, 'VOICE_RESPONSE_INVALID');
    seenCursors.add(result.nextCursor);
    cursor = result.nextCursor;
  }
  throw new VoiceError(503, 'VOICE_RESPONSE_INVALID');
}
