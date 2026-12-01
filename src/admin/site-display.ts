import { isIP } from 'node:net';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createLogger } from '@mio/foundation/logging';
import { epochMs } from '@mio/foundation/time';
import ipaddr from 'ipaddr.js';
import { startHttpResponse, writeApiError } from '../http-response.ts';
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
const localDomainSuffixes = ['localhost', 'local', 'localdomain', 'internal', 'home.arpa'];
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const globalIPv6 = ipaddr.IPv6.parse('2000::');
const nat64 = ipaddr.IPv6.parse('64:ff9b::');

function isPublicIPv4(address: ipaddr.IPv4): boolean {
  return (
    ['unicast', 'as112', 'amt'].includes(address.range()) ||
    ['192.0.0.9', '192.0.0.10'].includes(address.toString())
  );
}

function isPublicAddress(hostname: string): boolean {
  const address = ipaddr.process(hostname);
  if (address instanceof ipaddr.IPv4) return isPublicIPv4(address);
  if (address.match(nat64, 96))
    return isPublicIPv4(new ipaddr.IPv4(address.toByteArray().slice(-4)));
  return (
    address.match(globalIPv6, 3) &&
    (['unicast', 'amt', 'as112v6', 'orchid2', 'droneRemoteIdProtocolEntityTags'].includes(
      address.range(),
    ) ||
      ['2001:1::1', '2001:1::2', '2001:1::3'].includes(address.toRFC5952String()))
  );
}

function isPublicImageUrl(value: string): boolean {
  if (value.length > 2048 || /[\s\p{Cc}\\]/u.test(value)) return false;
  const authority = /^https:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.includes('@')) return false;
  const url = URL.parse(value);
  if (!url) return false;
  const hasRootDot = url.hostname.endsWith('.');
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIP(hostname)) return isPublicAddress(hostname);
  const labels = hostname.split('.');
  return (
    hostname.length <= 253 &&
    (labels.length > 1 || hasRootDot) &&
    labels.every((label) => dnsLabel.test(label)) &&
    !localDomainSuffixes.some((suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`))
  );
}

function siteMediaItem(input: unknown): SiteMediaItem | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const { imageUrl, isEnabled } = input as Record<string, unknown>;
  if (Object.keys(input).length !== 2 || typeof isEnabled !== 'boolean') return null;
  if (imageUrl === null) return isEnabled ? null : hiddenItem;
  if (typeof imageUrl !== 'string' || !isPublicImageUrl(imageUrl)) return null;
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
