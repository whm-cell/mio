import dns from 'node:dns';
import type { LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import type { LookupFunction } from 'node:net';
import ipaddr from 'ipaddr.js';
import { Agent, fetch as undiciFetch } from 'undici';
import type { Dispatcher } from 'undici';

type ResolveAll = (
  hostname: string,
  done: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

const localDomainSuffixes = ['localhost', 'local', 'localdomain', 'internal', 'home.arpa'];
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const globalIPv6 = ipaddr.IPv6.parse('2000::');
const nat64 = ipaddr.IPv6.parse('64:ff9b::');
const queryOrFragment = /[?#]/;
const urlLimit = 2048;

// ipaddr.js recognizes the IANA special-purpose ranges; mapped IPv4 must be classified as IPv4.
function publicAddress(value: string): boolean {
  if (!isIP(value)) return false;
  const address = ipaddr.process(value);
  if (address instanceof ipaddr.IPv4) {
    const canonical = address.toString();
    return (
      ['unicast', 'as112', 'amt'].includes(address.range()) ||
      canonical === '192.0.0.9' ||
      canonical === '192.0.0.10'
    );
  }
  // The globally reachable NAT64 prefix embeds an IPv4 destination; reject private translations.
  if (address.match(nat64, 96)) {
    const a = address.parts[6]!;
    const b = address.parts[7]!;
    return publicAddress(`${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`);
  }
  if (!address.match(globalIPv6, 3)) return false;
  return (
    ['unicast', 'amt', 'as112v6', 'orchid2', 'droneRemoteIdProtocolEntityTags'].includes(
      address.range(),
    ) || ['2001:1::1', '2001:1::2', '2001:1::3'].includes(address.toRFC5952String())
  );
}

function parseHttpUrl(value: string): URL | null {
  if (/[\s\p{Cc}\\]/u.test(value)) return null;
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.includes('@')) return null;
  return URL.parse(value);
}

function addressHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '');
}

function publicDomain(hostname: string, allowSingleRootLabel = false): boolean {
  const domain = hostname.replace(/\.$/, '');
  const labels = domain.split('.');
  return (
    domain.length <= 253 &&
    (labels.length > 1 || (allowSingleRootLabel && hostname.endsWith('.'))) &&
    labels.every((label) => dnsLabel.test(label)) &&
    !localDomainSuffixes.some((suffix) => domain === suffix || domain.endsWith(`.${suffix}`))
  );
}

function parsePublicHttpsDestination(value: string): URL | null {
  const url = parseHttpUrl(value);
  if (url?.protocol !== 'https:') return null;
  const hostname = addressHostname(url);
  const allowed = isIP(hostname) ? publicAddress(hostname) : publicDomain(hostname, true);
  return allowed ? url : null;
}

/** Validate a saved HTTPS URL without resolving DNS or dereferencing it. */
export function parsePublicHttpsUrl(value: string): URL | null {
  return value.length <= urlLimit ? parsePublicHttpsDestination(value) : null;
}

function normalizeBaseUrl(url: URL): string | null {
  const baseUrl = url.href.replace(/\/+$/, '');
  return baseUrl.length <= urlLimit ? baseUrl : null;
}

/** Normalize a public HTTPS base, retaining its entire path prefix. */
export function parsePublicHttpsBaseUrl(value: string): string | null {
  if (queryOrFragment.test(value)) return null;
  const url = parsePublicHttpsUrl(value);
  return url ? normalizeBaseUrl(url) : null;
}

function loopbackAddress(value: string): boolean {
  return Boolean(isIP(value)) && ipaddr.process(value).range() === 'loopback';
}

function parseCustomProviderDestination(
  value: string,
): { kind: 'public' | 'loopback'; url: URL } | null {
  if (queryOrFragment.test(value)) return null;
  const url = parseHttpUrl(value);
  if (!url) return null;
  const hostname = addressHostname(url);
  if (hostname === 'localhost' || loopbackAddress(hostname)) return { kind: 'loopback', url };
  const allowed = isIP(hostname) ? publicAddress(hostname) : publicDomain(hostname);
  return allowed ? { kind: 'public', url } : null;
}

/** Normalize a custom provider's complete base and classify it without resolving DNS. */
export function parseCustomProviderBaseUrl(
  value: string,
): { kind: 'invalid' } | { kind: 'public' | 'loopback'; baseUrl: string } {
  const destination = value.length <= urlLimit && parseCustomProviderDestination(value);
  if (!destination) return { kind: 'invalid' };
  const baseUrl = normalizeBaseUrl(destination.url);
  return baseUrl ? { kind: destination.kind, baseUrl } : { kind: 'invalid' };
}

type PublicHttpsDependencies = {
  resolveAll?: ResolveAll;
  createAgent?: (lookup: LookupFunction) => Dispatcher;
  fetch?: typeof undiciFetch;
};

function requirePublicHttps(url: URL, signal: AbortSignal): void {
  signal.throwIfAborted();
  if (url.protocol !== 'https:' || url.username || url.password || url.port)
    throw new Error('IMAGE_RESULT_UNSAFE');
  const hostname = addressHostname(url);
  if (isIP(hostname) && !publicAddress(hostname)) throw new Error('IMAGE_RESULT_UNSAFE');
}

function vettedLookup(
  resolveAll: ResolveAll = (name, done) => dns.lookup(name, { all: true, verbatim: true }, done),
  allowAddress = publicAddress,
): LookupFunction {
  return (name, options, done) => {
    let completed = false;
    try {
      resolveAll(name, (error, addresses) => {
        completed = true;
        if (error) return done(error, '', 0);
        const allowedAddresses = addresses
          .filter(
            (item) =>
              isIP(item.address) === item.family &&
              (!options.family || options.family === item.family) &&
              allowAddress(item.address),
          )
          .sort((a, b) => a.family - b.family);
        const first = allowedAddresses[0];
        if (!first)
          return done(
            Object.assign(new Error('IMAGE_RESULT_UNSAFE'), { code: 'ENOTFOUND' }),
            '',
            0,
          );
        if (options.all) return done(null, allowedAddresses);
        return done(null, first.address, first.family);
      });
    } catch (error) {
      if (completed) throw error;
      done(Object.assign(new Error('IMAGE_RESULT_UNSAFE'), { code: 'ENOTFOUND' }), '', 0);
    }
  };
}

function publicFetch(
  url: URL,
  signal: AbortSignal,
  dispatcher: Dispatcher,
  transport: typeof undiciFetch,
) {
  return transport(url, { method: 'GET', redirect: 'error', signal, dispatcher });
}

type PublicHttpsFetchDependencies = PublicHttpsDependencies & {
  timeoutMs?: number;
  maxResponseBytes?: number;
};

function boundedResponse(
  response: Awaited<ReturnType<typeof undiciFetch>>,
  signal: AbortSignal,
  maxBytes: number,
  requestError: () => Error,
  dispatcher: Dispatcher,
): Response {
  const headers = [...response.headers];
  const reader = response.body?.getReader();
  const destroy = () => dispatcher.destroy().catch(() => {});
  if (!reader) {
    void destroy();
    return new Response(null, { status: response.status, headers });
  }

  let size = 0;
  let finished = false;
  let abort: () => void;
  const finish = (cancel = false) => {
    if (finished) return;
    finished = true;
    signal.removeEventListener('abort', abort);
    if (cancel) void reader.cancel().catch(() => {});
    reader.releaseLock();
    return destroy();
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      abort = () => {
        controller.error(requestError());
        void finish(true);
      };
      signal.addEventListener('abort', abort, { once: true });
    },
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (finished) return;
        if (done) {
          controller.close();
          await finish();
          return;
        }
        size += value.byteLength;
        if (size > maxBytes) {
          controller.error(new Error('PUBLIC_HTTPS_RESPONSE_TOO_LARGE'));
          await finish(true);
          return;
        }
        controller.enqueue(value);
      } catch {
        if (finished) return;
        controller.error(requestError());
        await finish(true);
      }
    },
    cancel: () => finish(true),
  });
  return new Response(stream, { status: response.status, headers });
}

function createBoundedFetch(
  resolveDestination: (request: Request, input: Parameters<typeof fetch>[0]) => URL | null,
  lookup: LookupFunction,
  {
    createAgent,
    fetch: transport = undiciFetch,
    timeoutMs = 120_000,
    maxResponseBytes = 16 * 1024 * 1024,
  }: PublicHttpsFetchDependencies,
): typeof fetch {
  return async (input, init) => {
    let request: Request;
    try {
      request = new Request(input, init);
    } catch {
      throw new Error('PUBLIC_HTTPS_REQUEST_FAILED');
    }
    const url = resolveDestination(request, input);
    if (!url) throw new Error('PUBLIC_HTTPS_REQUEST_FAILED');

    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([request.signal, timeout]);
    const requestError = () =>
      new Error(
        request.signal.aborted
          ? 'PUBLIC_HTTPS_CANCELLED'
          : timeout.aborted
            ? 'PUBLIC_HTTPS_TIMEOUT'
            : 'PUBLIC_HTTPS_REQUEST_FAILED',
      );
    if (signal.aborted) throw requestError();
    const dispatcher = createAgent?.(lookup) ?? new Agent({ connect: { lookup } });
    try {
      const body = typeof init?.body === 'string' ? init.body : request.body;
      const response = await transport(url, {
        method: request.method,
        headers: [...request.headers],
        ...(body === null ? {} : { body, duplex: 'half' }),
        signal,
        redirect: 'error',
        dispatcher,
      });
      signal.throwIfAborted();
      return boundedResponse(response, signal, maxResponseBytes, requestError, dispatcher);
    } catch {
      await dispatcher.destroy().catch(() => {});
      throw requestError();
    }
  };
}

/** A public HTTPS request with a vetted connection, deadline and streaming byte limit. */
export function createPublicHttpsFetch(
  dependencies: PublicHttpsFetchDependencies = {},
): typeof fetch {
  return createBoundedFetch(
    ({ url }) => (queryOrFragment.test(url) ? null : parsePublicHttpsDestination(url)),
    vettedLookup(dependencies.resolveAll),
    dependencies,
  );
}

export const publicHttpsFetch = createPublicHttpsFetch();

/** The caller must authorize loopback before constructing a custom provider transport. */
export function createCustomProviderFetch({
  allowLoopback,
  ...dependencies
}: PublicHttpsFetchDependencies & { allowLoopback: boolean }): typeof fetch {
  return createBoundedFetch(
    (request, input) => {
      const destination = parseCustomProviderDestination(
        typeof input === 'string' ? input : request.url,
      );
      if (!destination || (destination.kind === 'loopback' && !allowLoopback)) return null;
      return destination.url;
    },
    vettedLookup(
      dependencies.resolveAll,
      (ip) => publicAddress(ip) || (allowLoopback && loopbackAddress(ip)),
    ),
    dependencies,
  );
}

/** Reuse vetted connections until the image service has drained its downloads. */
export function createPublicHttpsDownloader(dependencies: PublicHttpsDependencies = {}) {
  const lookup = vettedLookup(dependencies.resolveAll);
  const agent =
    dependencies.createAgent?.(lookup) ??
    new Agent({ connect: { lookup }, keepAliveTimeout: 15_000, keepAliveMaxTimeout: 30_000 });
  const transport = dependencies.fetch ?? undiciFetch;
  return {
    async download<T>(
      url: URL,
      signal: AbortSignal,
      consume: (response: Response) => Promise<T>,
    ): Promise<T> {
      requirePublicHttps(url, signal);
      const abort = new AbortController();
      const response = await publicFetch(
        url,
        AbortSignal.any([signal, abort.signal]),
        agent,
        transport,
      );
      try {
        return await consume(response as unknown as Response);
      } finally {
        if (response.body?.locked) abort.abort();
        else await response.body?.cancel().catch(() => {});
      }
    },
    close: () => agent.close(),
  };
}

/** Consume one public HTTPS response while its private dispatcher is alive. */
export async function withPublicHttps<T>(
  url: URL,
  signal: AbortSignal,
  consume: (response: Response) => Promise<T>,
  dependencies: PublicHttpsDependencies = {},
): Promise<T> {
  requirePublicHttps(url, signal);
  const lookup = vettedLookup(dependencies.resolveAll);
  const agent = dependencies.createAgent?.(lookup) ?? new Agent({ connect: { lookup } });
  let response: Awaited<ReturnType<typeof undiciFetch>> | undefined;
  let completed = false;
  try {
    response = await publicFetch(url, signal, agent, dependencies.fetch ?? undiciFetch);
    const result = await consume(response as unknown as Response);
    completed = true;
    return result;
  } finally {
    if (!completed || response?.body?.locked) await agent.destroy();
    else {
      try {
        await response?.body?.cancel();
        await agent.close();
      } catch {
        await agent.destroy();
      }
    }
  }
}
