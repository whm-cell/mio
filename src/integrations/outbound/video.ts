import type { VideoDriver } from '../../generations/video/contracts.ts';
import type { CustomProviderEndpoint } from '../../providers/contracts.ts';
import { setCustomProviderAuth } from './auth.ts';

export function createVideoRequestTarget(
  _driver: VideoDriver,
  fixedOrigin: string,
  endpoint?: CustomProviderEndpoint,
) {
  const baseUrl = endpoint?.baseUrl ?? fixedOrigin;
  const origin = new URL(baseUrl).origin;
  const providerKind: 'custom' | 'onelink' = endpoint ? 'custom' : 'onelink';
  return {
    providerKind,
    origin,
    url(path: string): URL {
      const url = new URL(endpoint ? baseUrl + path : path, fixedOrigin);
      if (
        url.origin !== origin ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        !path.startsWith('/') ||
        path.includes('..') ||
        path.includes('//')
      )
        throw new Error('VIDEO_ROUTE_INVALID');
      return url;
    },
    headers(
      apiKey: string,
      contentType?: 'application/json',
      additional: Record<string, string> = {},
    ): HeadersInit {
      const baseHeaders = {
        ...(contentType ? { 'Content-Type': contentType } : {}),
        ...additional,
      };
      if (!endpoint) return { Authorization: `Bearer ${apiKey}`, ...baseHeaders };
      const headers = new Headers(baseHeaders);
      setCustomProviderAuth(headers, endpoint.authMode, apiKey);
      return headers;
    },
  };
}
