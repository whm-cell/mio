import assert from 'node:assert/strict';

export function personalLibraryLiveBrowserOrigin(
  configured: string | undefined,
  requested?: string,
) {
  const origins: unknown = JSON.parse(configured ?? '[]');
  assert(
    Array.isArray(origins) && origins.every((origin) => typeof origin === 'string'),
    'LIVE_BROWSER_ORIGINS',
  );
  const origin = requested ?? (origins.length === 1 ? origins[0] : undefined);
  assert(typeof origin === 'string' && origins.includes(origin), 'LIVE_BROWSER_ORIGIN_REQUIRED');
  const parsed = new URL(origin);
  assert(
    ['http:', 'https:'].includes(parsed.protocol) &&
      parsed.origin === origin &&
      !parsed.username &&
      !parsed.password,
    'LIVE_BROWSER_ORIGIN',
  );
  return origin;
}

export function assertPersonalLibraryLiveCors(cors: {
  origin: string;
  status: number;
  allowOrigin: string | null;
  allowMethods: string | null;
  allowHeaders: string | null;
}) {
  assert(
    cors.status >= 200 && cors.status < 300 && cors.allowOrigin === cors.origin,
    'LIVE_COS_CORS',
  );
  assert(
    cors.allowMethods
      ?.split(',')
      .map((method) => method.trim().toUpperCase())
      .includes('PUT'),
    'LIVE_COS_CORS_METHOD',
  );
  const headers = cors.allowHeaders?.split(',').map((header) => header.trim().toLowerCase());
  assert(
    headers?.includes('*') || (headers?.includes('x-cos-acl') && headers.includes('content-type')),
    'LIVE_COS_CORS_HEADER',
  );
}

export function personalLibraryLiveEnvironment(
  runtime: NodeJS.ProcessEnv & { DSH_HOME: string; DSH_AGENTS_HOME: string },
  host: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv & { DSH_HOME: string; DSH_AGENTS_HOME: string } {
  return {
    ...host,
    ...Object.fromEntries(
      Object.entries(runtime).filter(
        ([key]) =>
          /^(MIO_AUTH_|MIO_COS_)/.test(key) ||
          [
            'MIO_API_TOKEN',
            'MIO_ASSETS_DATABASE_URL',
            'MIO_REDIS_URL',
            'MIO_REDIS_NAMESPACE',
            'MIO_HOST',
            'MIO_PORT',
            'NODE_ENV',
          ].includes(key),
      ),
    ),
    DSH_HOME: runtime.DSH_HOME,
    DSH_AGENTS_HOME: runtime.DSH_AGENTS_HOME,
    DSH_TELEMETRY_DISABLED: '1',
    MIO_PERSONAL_LIBRARY_ENABLED: 'true',
  };
}

/** Explicit dev databases may be separate. Never replace the configured asset URL with auth. */
export function personalLibraryLiveTargets(
  authURL: string,
  assetURL: string | undefined,
  port: number,
) {
  assert(assetURL, 'LIVE_ASSET_DATABASE_REQUIRED');
  const auth = new URL(authURL),
    assets = new URL(assetURL);
  for (const target of [auth, assets]) {
    assert(
      ['postgres:', 'postgresql:'].includes(target.protocol) &&
        ['127.0.0.1', 'localhost'].includes(target.hostname) &&
        Number(target.port || 5432) === port,
      'LIVE_DATABASE_TARGET',
    );
  }
  assert.equal(auth.pathname, '/mio_dev', 'LIVE_AUTH_DATABASE_TARGET');
  assert(['/mio_dev', '/mio_assets_dev'].includes(assets.pathname), 'LIVE_ASSET_DATABASE_TARGET');
  return { auth, assets, backups: auth.pathname === assets.pathname ? [auth] : [auth, assets] };
}
