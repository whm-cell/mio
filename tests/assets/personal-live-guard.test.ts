import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import {
  assertPersonalLibraryLiveCors,
  personalLibraryLiveBrowserOrigin,
  personalLibraryLiveEnvironment,
  personalLibraryLiveTargets,
} from './personal-live-targets.ts';

it('selects only an explicitly authorized frontend origin without treating auth base URL as browser configuration', () => {
  expect(personalLibraryLiveBrowserOrigin('["http://localhost:4310"]')).toBe(
    'http://localhost:4310',
  );
  expect(() =>
    personalLibraryLiveBrowserOrigin('["http://localhost:4310"]', 'http://localhost:4320'),
  ).toThrow('LIVE_BROWSER_ORIGIN_REQUIRED');
  expect(() => personalLibraryLiveBrowserOrigin('[]')).toThrow('LIVE_BROWSER_ORIGIN_REQUIRED');
  expect(() =>
    personalLibraryLiveBrowserOrigin('["http://localhost:4310","https://miiooai.com"]'),
  ).toThrow('LIVE_BROWSER_ORIGIN_REQUIRED');
});

it('checks the browser method and signed ACL header as well as the exact CORS origin', () => {
  const cors = {
    origin: 'http://localhost:4310',
    status: 200,
    allowOrigin: 'http://localhost:4310',
    allowMethods: 'GET, PUT',
    allowHeaders: 'Content-Type, X-COS-ACL',
  };
  expect(() => assertPersonalLibraryLiveCors(cors)).not.toThrow();
  for (const invalid of [
    { ...cors, status: 403 },
    { ...cors, allowOrigin: '*' },
    { ...cors, allowMethods: 'GET' },
    { ...cors, allowHeaders: 'Content-Type' },
  ])
    expect(() => assertPersonalLibraryLiveCors(invalid)).toThrow(/LIVE_COS_CORS/);
});
import { readComputeConfig } from '../../src/compute/config.ts';
import { readGenerationConfig } from '../../src/generations/config.ts';
import { readAssetConfig } from '../../src/assets/config.ts';

it('loads the real asset config without accidentally enabling unrelated business executors', () => {
  const source = {
    DSH_HOME: '/tmp/mio-live',
    DSH_AGENTS_HOME: '/tmp/mio-live/agents',
    MIO_COMPUTE_ENABLED: 'true',
    MIO_GENERATIONS_ENABLED: 'true',
    MIO_ASSETS_DATABASE_URL: 'postgresql://assets:unused@127.0.0.1:55432/mio_assets_dev',
    MIO_COS_BUCKET: 'mio-probe-1234567890',
    MIO_COS_REGION: 'ap-shanghai',
    MIO_COS_SECRET_ID: 'unused-id',
    MIO_COS_SECRET_KEY: 'unused-key',
  };
  const env = personalLibraryLiveEnvironment(source, {});
  expect(readComputeConfig(env)).toBeUndefined();
  expect(readGenerationConfig(env)).toBeUndefined();
  expect(readAssetConfig(env)?.databaseURL).toBe(source.MIO_ASSETS_DATABASE_URL);
  expect(env.MIO_PERSONAL_LIBRARY_ENABLED).toBe('true');
});

it('preserves an explicitly separate dev asset database and rejects fallback or non-dev targets', () => {
  const auth = 'postgresql://auth:unused@127.0.0.1:55432/mio_dev';
  const assets = 'postgresql://assets:unused@localhost:55432/mio_assets_dev';
  const separate = personalLibraryLiveTargets(auth, assets, 55432);
  expect(separate.assets.href).toBe(assets);
  expect(separate.backups.map((target) => target.pathname)).toEqual([
    '/mio_dev',
    '/mio_assets_dev',
  ]);
  expect(personalLibraryLiveTargets(auth, auth, 55432).backups).toHaveLength(1);
  for (const url of [
    undefined,
    'postgresql://assets:unused@external.invalid:55432/mio_assets_dev',
    'postgresql://assets:unused@127.0.0.1:55433/mio_assets_dev',
    'postgresql://assets:unused@127.0.0.1:55432/mio_test',
  ])
    expect(() => personalLibraryLiveTargets(auth, url, 55432)).toThrow(/LIVE_/);
});

it('refuses the retained personal-library live probe before reading dev settings without its explicit flag', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./personal-library-live.ts', import.meta.url))],
    {
      cwd: tmpdir(),
      env: { ...process.env, MIO_RUN_PERSONAL_LIBRARY_LIVE: 'no' },
      encoding: 'utf8',
      timeout: 10000,
    },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('PERSONAL_LIBRARY_LIVE_REQUIRES_EXPLICIT_TEST_ENV');
  expect(result.stdout).toBe('');
});
