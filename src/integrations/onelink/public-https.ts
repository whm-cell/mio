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
  if (address.match(ipaddr.IPv6.parse('64:ff9b::'), 96)) {
    const a = address.parts[6]!;
    const b = address.parts[7]!;
    return publicAddress(`${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`);
  }
  if (!address.match(ipaddr.IPv6.parse('2000::'), 3)) return false;
  return (
    ['unicast', 'amt', 'as112v6', 'orchid2', 'droneRemoteIdProtocolEntityTags'].includes(
      address.range(),
    ) || ['2001:1::1', '2001:1::2', '2001:1::3'].includes(address.toRFC5952String())
  );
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
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(hostname) && !publicAddress(hostname)) throw new Error('IMAGE_RESULT_UNSAFE');
}

function publicLookup(
  resolveAll: ResolveAll = (name, done) => dns.lookup(name, { all: true, verbatim: true }, done),
): LookupFunction {
  return (name, options, done) => {
    let completed = false;
    try {
      resolveAll(name, (error, addresses) => {
        completed = true;
        if (error) return done(error, '', 0);
        const publicAddresses = addresses
          .filter(
            (item) =>
              isIP(item.address) === item.family &&
              (!options.family || options.family === item.family) &&
              publicAddress(item.address),
          )
          .sort((a, b) => a.family - b.family);
        const first = publicAddresses[0];
        if (!first)
          return done(
            Object.assign(new Error('IMAGE_RESULT_UNSAFE'), { code: 'ENOTFOUND' }),
            '',
            0,
          );
        if (options.all) return done(null, publicAddresses);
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

/** Reuse vetted connections until the image service has drained its downloads. */
export function createPublicHttpsDownloader(dependencies: PublicHttpsDependencies = {}) {
  const lookup = publicLookup(dependencies.resolveAll);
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
  const lookup = publicLookup(dependencies.resolveAll);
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
