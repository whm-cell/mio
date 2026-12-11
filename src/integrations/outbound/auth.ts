import type { ChatProtocol, CustomProviderAuthMode } from '../../providers/contracts.ts';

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
