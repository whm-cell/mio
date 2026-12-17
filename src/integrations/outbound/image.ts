import { geminiImageLimits, isValidImageRoutePath } from '../../generations/image/contracts.ts';
import type { ImageDriver, ImageProviderKind } from '../../generations/image/contracts.ts';
import type { CustomProviderEndpoint } from '../../providers/contracts.ts';
import { setCustomProviderAuth } from './auth.ts';

export const ASYNC_TASK_ID = /^[A-Za-z0-9._:-]{1,256}$/;

export interface ImageRequestTarget {
  readonly providerKind: ImageProviderKind;
  submitUrl(path: string | null | undefined, modelId?: string): string | null;
  queryUrl(template: string | null | undefined, taskId: string): string | null;
  headers(apiKey: string, contentType?: 'application/json'): HeadersInit;
}

export function createImageRequestTarget(
  driver: ImageDriver,
  fixedOrigin: string,
  endpoint?: CustomProviderEndpoint,
): ImageRequestTarget {
  const providerKind = endpoint ? 'custom' : 'onelink';
  const baseUrl = endpoint?.baseUrl ?? fixedOrigin;
  return {
    providerKind,
    submitUrl(path, modelId) {
      if (!isValidImageRoutePath(path, driver, false, providerKind)) return null;
      if (driver === 'gemini-images') {
        if (!modelId || !geminiImageLimits(modelId)) return null;
        return baseUrl + path.replace('{model}', encodeURIComponent(modelId));
      }
      return baseUrl + path;
    },
    queryUrl(template, taskId) {
      if (
        !ASYNC_TASK_ID.test(taskId) ||
        !isValidImageRoutePath(template, driver, true, providerKind)
      )
        return null;
      const path = template.replace('{task_id}', encodeURIComponent(taskId));
      if (path.includes('..') || (providerKind === 'custom' && path.split('/').includes('.')))
        return null;
      return baseUrl + path;
    },
    headers(apiKey, contentType) {
      const baseHeaders: Record<string, string> = contentType
        ? { 'Content-Type': contentType }
        : {};
      if (!endpoint) return { Authorization: `Bearer ${apiKey}`, ...baseHeaders };
      const headers = new Headers(baseHeaders);
      setCustomProviderAuth(headers, endpoint.authMode, apiKey);
      return headers;
    },
  };
}
