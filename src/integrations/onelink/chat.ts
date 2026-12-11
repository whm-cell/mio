import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { ChatProtocol, CustomProviderAuthMode } from '../../providers/contracts.ts';
import { ONELINK_ORIGIN } from './models.ts';
import { createCustomProviderFetch } from './public-https.ts';

export interface ChatResponseFacts {
  status?: number;
  providerRequestId?: string;
  contextOverflow?: true;
}

const SAFE_CHAT_PATH = /^\/[A-Za-z0-9._/-]+$/;
const ERROR_BODY_LIMIT = 8 * 1024;
const ERROR_BODY_TIMEOUT_MS = 1000;
const CONTEXT_ERROR_CODE =
  /^(?:context_length_exceeded|context_window_exceeded|model_context_window_exceeded|context_overflow)$/i;
const CONTEXT_ERROR_MESSAGES = [
  /^prompt (?:is )?too long:\s*[\d,]+ tokens?\s*>\s*[\d,]+ maximum\b/i,
  /^context (?:length|window) exceeded\b/i,
  /^(?:(?:your|the) )?(?:input|prompt|request(?:ed token count)?|messages?)\b[^.!?\n]{0,40}\bexceeds? (?:the )?(?:model['’]s )?(?:maximum )?context (?:length|window)\b/i,
  /^this model['’]s maximum context length is [\d,]+ tokens?\. However, (?:you requested|your messages resulted in) [\d,]+ tokens?\b/i,
];

function isContextCode(value: unknown): boolean {
  return typeof value === 'string' && CONTEXT_ERROR_CODE.test(value);
}

function isContextMessage(value: unknown): boolean {
  return typeof value === 'string' && CONTEXT_ERROR_MESSAGES.some((pattern) => pattern.test(value));
}

/** Classify a provider diagnostic in memory without forwarding its untrusted detail. */
export function isChatContextOverflow(detail: string): boolean {
  if (detail.length > ERROR_BODY_LIMIT) return false;
  const text = detail.trim();
  if (!text.startsWith('{'))
    return isContextCode(text.replace(/^Provider finish_reason: /, '')) || isContextMessage(text);
  try {
    type ErrorFields = { code?: unknown; type?: unknown; message?: unknown };
    const payload = JSON.parse(text) as (ErrorFields & { error?: ErrorFields }) | null;
    const error = payload?.error ?? payload;
    return (
      isContextCode(error?.code) || isContextCode(error?.type) || isContextMessage(error?.message)
    );
  } catch {
    return false;
  }
}

async function readContextOverflow(response: Response, signal: AbortSignal): Promise<boolean> {
  const reader = response.body?.getReader();
  if (!reader) return false;
  let incomplete = false;
  const cancel = () => {
    incomplete = true;
    void reader.cancel().catch(() => {});
  };
  const timer = setTimeout(cancel, ERROR_BODY_TIMEOUT_MS);
  signal.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    signal.throwIfAborted();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > ERROR_BODY_LIMIT) return false;
      if (value.byteLength > 0) chunks.push(value);
    }
    return !incomplete && isChatContextOverflow(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

async function inspectResponse(
  response: Response,
  signal: AbortSignal,
  apiKey: string,
  facts: ChatResponseFacts,
  errorCode: string,
): Promise<Response> {
  facts.status = response.status;
  const id = response.headers.get('x-request-id') ?? response.headers.get('request-id');
  if (id && id.length <= 256 && !/[\u0000-\u001f\u007f]/.test(id) && !id.includes(apiKey))
    facts.providerRequestId = id;
  if (response.ok) return response;
  if (
    response.status === HTTP_STATUS.BAD_REQUEST ||
    response.status === HTTP_STATUS.PAYLOAD_TOO_LARGE ||
    response.status === 422
  ) {
    if (await readContextOverflow(response, signal)) facts.contextOverflow = true;
  } else void response.body?.cancel().catch(() => {});
  // SDKs flatten error bodies into strings. Keep only the status and classified context error.
  return new Response(JSON.stringify({ error: { message: errorCode } }), {
    status: response.status,
    headers: { 'content-type': 'application/json' },
  });
}

export function supportsCustomChatAuth(
  protocol: ChatProtocol,
  authMode: CustomProviderAuthMode,
): boolean {
  return authMode === 'bearer' || (protocol === 'anthropic-messages' && authMode === 'x-api-key');
}

export function setCustomProviderAuth(
  headers: Headers,
  authMode: CustomProviderAuthMode,
  apiKey: string,
): void {
  headers.delete('authorization');
  headers.delete('x-api-key');
  try {
    if (authMode === 'x-api-key') headers.set('x-api-key', apiKey);
    else headers.set('authorization', `${authMode === 'token' ? 'Token' : 'Bearer'} ${apiKey}`);
  } catch {
    throw new Error('CUSTOM_PROVIDER_AUTH_INVALID');
  }
}

/** Inject the key only after matching the SDK's exact request to its trusted custom endpoint. */
export function customChatTransport(
  apiKey: string,
  endpoint: {
    sdkUrl: string;
    requestUrl: string;
    authMode: CustomProviderAuthMode;
    allowLoopback: boolean;
  },
  facts: ChatResponseFacts,
  onDispatch: () => void,
): typeof fetch {
  const transport = createCustomProviderFetch({ allowLoopback: endpoint.allowLoopback });
  return async (input, init) => {
    const request = new Request(input, init);
    if (request.url !== endpoint.sdkUrl || request.method !== 'POST')
      throw new Error('CUSTOM_PROVIDER_DESTINATION_DENIED');
    const headers = new Headers(request.headers);
    setCustomProviderAuth(headers, endpoint.authMode, apiKey);
    const outbound = {
      method: 'POST',
      headers,
      body: typeof init?.body === 'string' ? init.body : request.body,
      duplex: 'half' as const,
      redirect: 'error' as const,
      signal: request.signal,
    };
    onDispatch();
    const response = await transport(endpoint.requestUrl, outbound);
    // The SDK's debug logging can include successful response headers.
    if (response.ok) {
      for (const [name, value] of [...response.headers])
        if (name.includes(apiKey) || value.includes(apiKey)) response.headers.delete(name);
    }
    return inspectResponse(
      response,
      request.signal,
      apiKey,
      facts,
      'CUSTOM_PROVIDER_REQUEST_FAILED',
    );
  };
}

/** A request-owned transport. No credentials, redirects or retries escape this destination. */
export function chatTransport(
  apiKey: string,
  path: string,
  facts: ChatResponseFacts,
  transport: typeof fetch = fetch,
): typeof fetch {
  return async (input, init) => {
    if (!SAFE_CHAT_PATH.test(path) || path.includes('..') || path.includes('//'))
      throw new Error('ONELINK_DESTINATION_DENIED');
    // Retain the dispatched Request and its abort controller through response inspection.
    const request = new Request(input, { ...init, redirect: 'error' });
    const endpoint = `${ONELINK_ORIGIN}${path}`;
    // The fixed Anthropic SDK uses its beta Messages entry point. No other query is allowed.
    if (
      (request.url !== endpoint &&
        !(path === '/v1/messages' && request.url === `${endpoint}?beta=true`)) ||
      request.method !== 'POST'
    )
      throw new Error('ONELINK_DESTINATION_DENIED');
    request.headers.delete('x-api-key');
    request.headers.set('authorization', `Bearer ${apiKey}`);
    let response: Response;
    try {
      response = await transport(request);
    } catch {
      throw new Error('ONELINK_TRANSPORT_FAILED');
    }
    return inspectResponse(response, request.signal, apiKey, facts, 'ONELINK_REQUEST_FAILED');
  };
}
