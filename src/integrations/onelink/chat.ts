import { inspectChatResponse } from '../outbound/chat.ts';
import type { ChatResponseFacts } from '../outbound/chat.ts';
import { ONELINK_ORIGIN } from './models.ts';

export { setCustomProviderAuth, supportsCustomChatAuth } from '../outbound/auth.ts';
export { customChatTransport, isChatContextOverflow } from '../outbound/chat.ts';
export type { ChatResponseFacts } from '../outbound/chat.ts';

const SAFE_CHAT_PATH = /^\/[A-Za-z0-9._/-]+$/;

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
    return inspectChatResponse(response, request.signal, apiKey, facts, 'ONELINK_REQUEST_FAILED');
  };
}
