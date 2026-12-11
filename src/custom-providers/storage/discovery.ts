import { HTTP_STATUS } from '@mio/foundation/http-status';
import { setCustomProviderAuth } from '../../integrations/onelink/chat.ts';
import { createCustomProviderFetch } from '../../integrations/onelink/public-https.ts';
import type { ProviderPrincipal } from '../../providers/contracts.ts';
import type { CustomProviderStore } from './index.ts';
import type { CustomProviderTestError } from './contracts.ts';
import { isRawModelId } from './input.ts';
import { customModelIdMatchKeys } from './model-ids.ts';

type DiscoveryResult =
  | { discoveryAvailable: true; ids: string[]; error: null }
  | { discoveryAvailable: false; ids: []; error: CustomProviderTestError | null };

const jsonControlEscapes = new Map([
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
]);

function failed(error: CustomProviderTestError): DiscoveryResult {
  return { discoveryAvailable: false, ids: [], error };
}

function transportError(error: unknown): CustomProviderTestError {
  if (error instanceof Error && error.message === 'PUBLIC_HTTPS_TIMEOUT')
    return 'PROVIDER_TEST_TIMEOUT';
  if (error instanceof Error && error.message === 'PUBLIC_HTTPS_RESPONSE_TOO_LARGE')
    return 'PROVIDER_TEST_RESPONSE_TOO_LARGE';
  return 'PROVIDER_TEST_UPSTREAM_ERROR';
}

async function readIds(response: Response, apiKey: string): Promise<DiscoveryResult> {
  let raw: string;
  try {
    raw = await response.text();
  } catch (error) {
    return failed(transportError(error));
  }
  // Inspect escapes before JSON.parse discards duplicate fields. Bare quotes separate strings.
  const echoesKey =
    raw.includes(apiKey) ||
    raw
      .replace(/\\(u[0-9a-fA-F]{4}|["\\/bfnrt])|"/g, (_match, escape?: string) => {
        if (escape === undefined) return '\0';
        if (escape[0] === 'u') return String.fromCharCode(Number.parseInt(escape.slice(1), 16));
        return jsonControlEscapes.get(escape) ?? escape;
      })
      .includes(apiKey);
  if (echoesKey) return failed('PROVIDER_TEST_RESPONSE_INVALID');
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return failed('PROVIDER_TEST_RESPONSE_INVALID');
  }
  if (!body || typeof body !== 'object' || !('data' in body) || !Array.isArray(body.data))
    return failed('PROVIDER_TEST_RESPONSE_INVALID');

  const ids = new Set<string>();
  for (const entry of body.data) {
    const id: unknown = entry && typeof entry === 'object' ? entry.id : undefined;
    if (isRawModelId(id)) ids.add(id);
  }
  return { discoveryAvailable: true, ids: [...ids], error: null };
}

async function discover(
  { provider, apiKey, endpoint }: Awaited<ReturnType<CustomProviderStore['testTarget']>>,
  fetchModels: typeof fetch,
): Promise<DiscoveryResult> {
  const headers = new Headers({ accept: 'application/json' });
  setCustomProviderAuth(headers, provider.authMode, apiKey);
  const anthropic = provider.defaultProtocol === 'anthropic-messages';
  if (anthropic) headers.set('anthropic-version', '2023-06-01');
  let response: Response;
  try {
    response = await fetchModels(`${endpoint.baseUrl}/models`, {
      method: 'GET',
      headers,
      redirect: 'error',
    });
  } catch (error) {
    return failed(transportError(error));
  }
  if (response.ok) return readIds(response, apiKey);
  await response.body?.cancel().catch(() => {});
  if (
    anthropic &&
    (response.status === HTTP_STATUS.NOT_FOUND ||
      response.status === HTTP_STATUS.METHOD_NOT_ALLOWED)
  )
    return { discoveryAvailable: false, ids: [], error: null };
  return failed(
    response.status === HTTP_STATUS.UNAUTHORIZED || response.status === HTTP_STATUS.FORBIDDEN
      ? 'PROVIDER_TEST_AUTH_FAILED'
      : 'PROVIDER_TEST_UPSTREAM_ERROR',
  );
}

export async function testCustomProvider(
  store: CustomProviderStore,
  actor: ProviderPrincipal,
  id: string,
  suggestionTargets: (actor: ProviderPrincipal) => Promise<readonly string[]>,
  fetchModels?: typeof fetch,
) {
  const target = await store.testTarget(actor.userId, id);
  const result = await discover(
    target,
    fetchModels ??
      createCustomProviderFetch({
        allowLoopback: target.endpoint.allowLoopback,
        timeoutMs: 10_000,
        maxResponseBytes: 2 * 1024 * 1024,
      }),
  );
  const provider = await store.recordTest(actor.userId, id, target.provider.revision, result.error);

  // Reuse normalized keys without comparing every pair of provider and platform IDs.
  const targets = new Set(
    result.ids.length ? (await suggestionTargets(actor)).flatMap(customModelIdMatchKeys) : [],
  );
  const suggestedIds = result.ids.filter((rawId) =>
    customModelIdMatchKeys(rawId).some((key) => key.length > 0 && targets.has(key)),
  );
  return {
    provider,
    status: result.error === null ? 'connected' : 'failed',
    checkedAt: provider.lastTestAt!,
    ...result,
    suggestedIds,
  };
}
