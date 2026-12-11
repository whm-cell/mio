import type { IncomingMessage, ServerResponse } from 'node:http';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createLogger } from '@mio/foundation/logging';
import { epochMs } from '@mio/foundation/time';
import { startHttpResponse, writeApiError } from '../http-response.ts';
import { parsePublicHttpsUrl } from '../integrations/onelink/public-https.ts';
import { AdminError } from './contracts.ts';
import type { SiteDisplaySettings, SiteDisplayUpdate, SiteMediaItem } from './contracts.ts';

type SiteDisplayMedia = Pick<SiteDisplaySettings, 'banner' | 'communityQr'>;

const hiddenItem: SiteMediaItem = Object.freeze({ imageUrl: null, isEnabled: false });
export const defaultSiteDisplaySettings: SiteDisplaySettings = Object.freeze({
  revision: 0,
  banner: hiddenItem,
  communityQr: hiddenItem,
  updatedBy: null,
  updatedAt: null,
});

const log = createLogger('app', 'site-display');
const refreshIntervalMs = 1000;
const maximumSnapshotAgeMs = 5000;

function siteMediaItem(input: unknown): SiteMediaItem | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const { imageUrl, isEnabled } = input as Record<string, unknown>;
  if (Object.keys(input).length !== 2 || typeof isEnabled !== 'boolean') return null;
  if (imageUrl === null) return isEnabled ? null : hiddenItem;
  if (typeof imageUrl !== 'string' || !parsePublicHttpsUrl(imageUrl)) return null;
  return { imageUrl, isEnabled };
}

export function parseSiteDisplayMedia(value: Record<string, unknown>): SiteDisplayMedia | null {
  if (Object.keys(value).length !== 2) return null;
  const banner = siteMediaItem(value.banner);
  const communityQr = siteMediaItem(value.communityQr);
  return banner && communityQr ? { banner, communityQr } : null;
}

export function validateSiteDisplayUpdate(input: Record<string, unknown>): SiteDisplayUpdate {
  const { expectedRevision, ...value } = input;
  const media = parseSiteDisplayMedia(value);
  if (
    typeof expectedRevision !== 'number' ||
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 0 ||
    !media
  )
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  return { expectedRevision, ...media };
}

function immutableSettings(settings: SiteDisplaySettings): SiteDisplaySettings {
  return Object.freeze({
    ...settings,
    banner: Object.freeze({ ...settings.banner }),
    communityQr: Object.freeze({ ...settings.communityQr }),
  });
}

export function createSiteDisplaySnapshot(store: {
  initialSiteDisplay: { settings: SiteDisplaySettings; readAt: number };
  readSiteDisplaySettings(): Promise<SiteDisplaySettings>;
}) {
  let value = immutableSettings(store.initialSiteDisplay.settings);
  let observedAt = store.initialSiteDisplay.readAt;
  let pending: Promise<SiteDisplaySettings> | undefined;
  let closed = false;
  const save = (next: SiteDisplaySettings, readAt = epochMs()) => {
    if (
      !closed &&
      (next.revision > value.revision || (next.revision === value.revision && readAt >= observedAt))
    ) {
      value = immutableSettings(next);
      observedAt = readAt;
    }
    return value;
  };
  const refresh = () => {
    if (closed)
      return Promise.reject(
        new AdminError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'SITE_DISPLAY_UNAVAILABLE'),
      );
    return (pending ??= (async () => {
      const readAt = epochMs();
      return save(await store.readSiteDisplaySettings(), readAt);
    })().finally(() => {
      pending = undefined;
    }));
  };
  const timer = setInterval(() => {
    if (!pending) void refresh().catch(() => log.warn('SITE_DISPLAY_REFRESH_UNAVAILABLE'));
  }, refreshIntervalMs);
  timer.unref();

  return {
    save,
    refresh,
    get() {
      return closed || epochMs() >= observedAt + maximumSnapshotAgeMs ? null : value;
    },
    async close() {
      closed = true;
      clearInterval(timer);
      if (pending) await Promise.allSettled([pending]);
    },
  };
}

export function createSiteDisplayHandler(
  readSnapshot: () => SiteDisplaySettings | null,
  allowedOrigins: readonly string[],
) {
  const origins = new Set(allowedOrigins);
  return (request: IncomingMessage, response: ServerResponse): void => {
    const requestId = startHttpResponse(response);
    const fail = (status: number, code: string) =>
      writeApiError(response, status, { code, message: code, requestId }, 'application/json');
    const origin = request.headers.origin;
    if (origin !== undefined && !origins.has(origin))
      return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_DENIED');
    if (origin) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Access-Control-Allow-Credentials', 'true');
      response.setHeader('Vary', 'Origin');
    }
    if (request.method !== 'GET' && request.method !== 'OPTIONS') {
      response.setHeader('Allow', 'GET, OPTIONS');
      return fail(HTTP_STATUS.METHOD_NOT_ALLOWED, 'METHOD_NOT_ALLOWED');
    }
    const url = URL.parse(request.url ?? '/', 'http://mio.invalid');
    if (!url || url.search) return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
    if (request.method === 'OPTIONS') {
      if (!origin) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
      response.writeHead(HTTP_STATUS.NO_CONTENT, {
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      response.end();
      return;
    }
    const snapshot = readSnapshot();
    if (!snapshot) return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'SITE_DISPLAY_UNAVAILABLE');
    const { banner, communityQr } = snapshot;
    response.writeHead(HTTP_STATUS.OK, { 'Content-Type': 'application/json' });
    response.end(
      JSON.stringify({
        banner: banner.isEnabled ? banner : hiddenItem,
        communityQr: communityQr.isEnabled ? communityQr : hiddenItem,
      }),
    );
  };
}
