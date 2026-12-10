import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { authDatabase } from '../support/auth-database.ts';
import { portableComponent, portableRoot } from './portable-root.ts';

const [directory, mode, ...extra] = process.argv.slice(2);
if ((mode !== undefined && mode !== '--with-conversations') || extra.length > 0)
  throw new Error('Usage: portable-artifact-probe <artifact-root> [--with-conversations]');
const withConversations = mode === '--with-conversations';
if (withConversations && !process.env.MIO_TEST_DATABASE_URL)
  throw new Error('PORTABLE_CONVERSATIONS_DATABASE_REQUIRED: set MIO_TEST_DATABASE_URL');
const root = portableRoot(directory);
const a = portableComponent(root, 'a');
const b = portableComponent(root, 'b');
const plugin = join(a, 'node_modules/@mio/plugin');
const tools = join(plugin, 'dist/tools/scripts/service');
const dsh = join(a, 'node_modules/@deepseek-ai/dsh');
const common = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  TMPDIR: process.env.TMPDIR ?? '/tmp',
  LANG: process.env.LANG ?? 'C',
};
for (const name of ['vitest', 'typescript', 'eslint']) {
  if (existsSync(join(a, 'node_modules', name)))
    throw new Error(`PORTABLE_SERVICE_A_DEV_DEPENDENCY: ${name}`);
}
for (const artifact of [plugin, b]) {
  const script = `for (const entry of ['logging','errors','http-status','time','identifiers','hash']) {
    const loaded = await import('@mio/foundation/' + entry);
    if (!Object.keys(loaded).length) throw new Error('EMPTY_FOUNDATION_ENTRY');
  }`;
  const loaded = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: artifact,
    env: common,
    encoding: 'utf8',
    timeout: 30000,
  });
  if (loaded.status !== 0) throw new Error('PORTABLE_FOUNDATION_LOAD_FAILED');
}
console.log('PORTABLE_FOUNDATION_ENTRIES_OK');
const hostPackage = JSON.parse(await readFile(join(dsh, 'package.json'), 'utf8')) as {
  version: string;
};
assert.equal(hostPackage.version, '0.2.2-rc.1');
console.log(`PORTABLE_SERVICE_A_PRODUCTION_DEPS_OK dsh=${hostPackage.version}`);
const state = join(root, 'smoke-state');
await mkdir(state, { mode: 0o700 });
const home = join(state, 'home');
const profileTool = join(tools, 'prepare-profile.js');
for (let i = 0; i < 2; i++) {
  const prepared = spawnSync(process.execPath, [profileTool, home, plugin], {
    cwd: root,
    env: common,
    encoding: 'utf8',
    timeout: 30000,
  });
  if (prepared.status !== 0) throw new Error('PORTABLE_PROFILE_PREPARE_FAILED');
}
const server = createServer();
await new Promise<void>((resolveListen, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolveListen);
});
const address = server.address();
if (!address || typeof address === 'string') throw new Error('PORTABLE_PORT_MISSING');
const port = address.port;
await new Promise<void>((resolveClose, reject) =>
  server.close((error) => (error ? reject(error) : resolveClose())),
);
const origin = `http://127.0.0.1:${port}`;
const workerDirectory = join(state, 'worker');
await mkdir(workerDirectory, { mode: 0o700 });
const initialized = spawnSync(process.execPath, [join(b, 'dist/main.js'), 'init'], {
  cwd: root,
  env: { ...common, MIO_COMPUTE_DIRECTORY: workerDirectory, MIO_COMPUTE_INSTANCE_ID: randomUUID() },
  encoding: 'utf8',
  timeout: 30000,
});
if (initialized.status !== 0) throw new Error('PORTABLE_WORKER_INIT_FAILED');
const token = randomBytes(32).toString('hex');
const database = withConversations ? await authDatabase() : undefined;
try {
  const auth = database
    ? {
        MIO_AUTH_DATABASE_URL: database.url,
        MIO_AUTH_BASE_URL: origin,
        MIO_AUTH_SECRET: randomBytes(40).toString('hex'),
        MIO_AUTH_RATE_LIMIT_BACKEND: 'database',
        MIO_CONVERSATIONS_DATABASE_URL: database.url,
      }
    : {};
  if (database) {
    for (const name of ['auth', 'conversations']) {
      const migrated = spawnSync(process.execPath, [join(tools, `migrate-${name}.js`), '--apply'], {
        cwd: root,
        env: { ...common, ...auth },
        encoding: 'utf8',
        timeout: 30000,
      });
      if (migrated.status !== 0) throw new Error(`PORTABLE_MIGRATION_FAILED:${name}`);
    }
  }
  const env = {
    ...common,
    ...auth,
    HOME: state,
    DSH_HOME: home,
    DSH_AGENTS_HOME: join(state, 'agents'),
    DSH_TELEMETRY_DISABLED: '1',
    MIO_API_TOKEN: token,
    MIO_HOST: '127.0.0.1',
    MIO_PORT: String(port),
  };
  const log = openSync(join(state, 'dsh.log'), 'a', 0o600);
  let child;
  try {
    child = spawn(process.execPath, [join(dsh, 'lib/bin.js'), '--profile', 'mio'], {
      cwd: root,
      env,
      stdio: ['ignore', log, log],
    });
  } finally {
    closeSync(log);
  }
  const exited = new Promise<void>((resolveExit) => child.once('close', () => resolveExit()));
  let childError: Error | undefined;
  child.on('error', (error) => {
    childError ??= error;
  });
  let probeError: unknown;
  let shutdownTimedOut = false;
  try {
    let ready = false;
    for (let i = 0; i < 120; i++) {
      if (childError) throw childError;
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error('PORTABLE_DSH_EXITED');
      try {
        if ((await fetch(`${origin}/readyz`, { signal: AbortSignal.timeout(500) })).ok) {
          ready = true;
          break;
        }
      } catch {
        /* Waiting for the isolated listener. */
      }
      await delay(100);
    }
    if (!ready) throw new Error('PORTABLE_DSH_NOT_READY');
    const request = (path: string, init?: RequestInit) =>
      fetch(`${origin}${path}`, { ...init, redirect: 'error', signal: AbortSignal.timeout(3000) });
    const capabilities = await request('/api/v1/capabilities', {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(capabilities.status, 200);
    const unauthorized = await request('/api/v1/capabilities');
    assert.equal(unauthorized.status, 401);
    if (withConversations) {
      const { sessions } = (await capabilities.json()) as { sessions: unknown };
      assert.equal(sessions, true, 'PORTABLE_CONVERSATIONS_DISABLED');
      const signup = await request('/api/auth/sign-up/email', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Portable',
          email: `portable-${randomUUID()}@example.test`,
          password: randomBytes(24).toString('hex'),
        }),
      });
      assert.equal(signup.status, 200, 'PORTABLE_SIGNUP_FAILED');
      const cookieName = 'mio.session_token=';
      const cookie = signup.headers
        .getSetCookie()
        .find((value) => value.startsWith(cookieName))
        ?.split(';', 1)[0];
      assert(cookie && cookie.length > cookieName.length, 'PORTABLE_SESSION_COOKIE_MISSING');
      const created = await request('/api/v1/conversations', {
        method: 'POST',
        headers: { origin, cookie, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(created.status, 201, 'PORTABLE_CONVERSATION_CREATE_FAILED');
      const { id, state: conversationState } = (await created.json()) as {
        id: unknown;
        state: unknown;
      };
      assert.equal(conversationState, 'ready', 'PORTABLE_CONVERSATION_NOT_READY');
      assert(typeof id === 'string' && id.length > 0, 'PORTABLE_CONVERSATION_ID_MISSING');
      const history = await request(`/api/v1/conversations/${encodeURIComponent(id)}/history`, {
        headers: { origin, cookie },
      });
      assert.equal(history.status, 200, 'PORTABLE_CONVERSATION_HISTORY_FAILED');
    }
  } catch (error) {
    probeError = error;
  } finally {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const deadline = new AbortController();
      try {
        const stopped = await Promise.race([
          exited.then(() => true),
          delay(10000, false, { signal: deadline.signal }),
        ]);
        if (!stopped) {
          shutdownTimedOut = true;
          child.kill('SIGKILL');
        }
      } finally {
        deadline.abort();
      }
    }
    await exited;
  }
  if (shutdownTimedOut) throw new Error('PORTABLE_DSH_STILL_STOPPING', { cause: probeError });
  if (probeError !== undefined) throw probeError;
  if (childError) throw childError;
} finally {
  await database?.close();
}
if (withConversations)
  console.log(
    'PORTABLE_CONVERSATIONS_OK capabilities=200 sessions=true signup=200 create=201 state=ready history=200',
  );
console.log('PORTABLE_DSH_PLUGIN_AND_WORKER_INIT_OK');
