import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { CustomProviderAuthMode } from '../../providers/contracts.ts';
import { setCustomProviderAuth } from './auth.ts';
import { createCustomProviderFetch } from './http.ts';
import { extractUpstreamErrorMessage, readBoundedErrorJson } from './public-error.ts';

export interface ChatResponseFacts {
  status?: number;
  providerRequestId?: string;
  contextOverflow?: true;
  publicErrorMessage?: string;
}

const ERROR_BODY_LIMIT = 8 * 1024;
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
export function isChatContextOverflow(detail: string | Record<string, unknown>): boolean {
  let value: unknown = detail;
  if (typeof detail === 'string') {
    if (detail.length > ERROR_BODY_LIMIT) return false;
    const text = detail.trim();
    if (!text.startsWith('{'))
      return isContextCode(text.replace(/^Provider finish_reason: /, '')) || isContextMessage(text);
    try {
      value = JSON.parse(text);
    } catch {
      return false;
    }
  }
  type ErrorFields = { code?: unknown; type?: unknown; message?: unknown };
  const payload = value as (ErrorFields & { error?: ErrorFields }) | null;
  const error = payload?.error ?? payload;
  return (
    isContextCode(error?.code) || isContextCode(error?.type) || isContextMessage(error?.message)
  );
}

export async function inspectChatResponse(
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
    response.status === HTTP_STATUS.REQUEST_TIMEOUT ||
    response.status === 504 ||
    (response.status === 421 && errorCode === 'CUSTOM_PROVIDER_REQUEST_FAILED')
  ) {
    void response.body?.cancel().catch(() => {});
  } else {
    const inspectOverflow = (detail: string | Record<string, unknown>) => {
      if (
        (response.status === HTTP_STATUS.BAD_REQUEST ||
          response.status === HTTP_STATUS.PAYLOAD_TOO_LARGE ||
          response.status === 422) &&
        isChatContextOverflow(detail)
      )
        facts.contextOverflow = true;
    };
    const payload = await readBoundedErrorJson(response, signal, {
      maxBytes: ERROR_BODY_LIMIT,
      onPlainText: inspectOverflow,
    });
    if (payload) {
      inspectOverflow(payload);
      const message = extractUpstreamErrorMessage(payload, [apiKey]);
      if (message) facts.publicErrorMessage = message;
    }
  }
  // The SDK only sees a stable synthetic code, never the upstream diagnostic.
  return new Response(JSON.stringify({ error: { message: errorCode } }), {
    status: response.status,
    headers: { 'content-type': 'application/json' },
  });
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
    return inspectChatResponse(
      response,
      request.signal,
      apiKey,
      facts,
      'CUSTOM_PROVIDER_REQUEST_FAILED',
    );
  };
}
