import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';

const entry = resolve('scripts/harness/validation-entry.ts');
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

function markerTest(name: string) {
  return `import { appendFileSync } from 'node:fs';\nimport { test } from 'vitest';\ntest(${JSON.stringify(name)}, () => appendFileSync(process.env.MARKER, ${JSON.stringify(name + '\n')}));\n`;
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'mio-validation-entry-'));
  directories.push(root);
  await Promise.all(
    ['tests/auth', 'tests/auth-extra', 'tests/empty', 'compute/tests', 'scripts/harness'].map(
      (path) => mkdir(join(root, path), { recursive: true }),
    ),
  );
  await symlink(resolve('node_modules'), join(root, 'node_modules'), 'dir');
  await symlink(entry, join(root, 'scripts/harness/validation-entry.ts'));
  await writeFile(join(root, 'package.json'), '{"type":"module"}\n');
  await writeFile(
    join(root, 'vitest.config.ts'),
    "export default { test: { include: ['tests/**/*.test.ts', 'compute/tests/**/*.test.ts'] } };\n",
  );
  await Promise.all(
    [
      ['tests/auth/main.test.ts', markerTest('main')],
      ['tests/auth/prefix-main.test.ts', markerTest('prefix')],
      ['tests/auth-extra/extra.test.ts', markerTest('extra')],
      ['compute/tests/worker.test.ts', markerTest('worker')],
      ['tests/auth/not-test.ts', 'export {};\n'],
    ].map(([path, content]) => writeFile(join(root, path!), content!)),
  );
  return root;
}

function start(root: string, args: string[], env: NodeJS.ProcessEnv = {}, detached = false) {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GITHUB_ACTIONS: '',
    MARKER: join(root, 'marker'),
  };
  delete childEnv.MIO_TEST_DATABASE_URL;
  delete childEnv.MIO_TEST_REDIS_URL;
  Object.assign(childEnv, env);
  return spawn(process.execPath, [entry, ...args], {
    cwd: root,
    env: childEnv,
    detached,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

async function finish(child: ChildProcessWithoutNullStreams) {
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const [code, signal] = await once(child, 'close');
  return { code, signal, output };
}

async function marker(root: string) {
  try {
    return (await readFile(join(root, 'marker'), 'utf8')).trim().split('\n').sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

it('rejects missing, broad, invalid and discovery-changing scopes before running tests', async () => {
  const root = await fixture();
  await writeFile(join(root, 'outside.test.ts'), 'export {};\n');
  await symlink(join(root, 'outside.test.ts'), join(root, 'tests/auth/escape.test.ts'));
  for (const args of [
    [],
    ['--reporter', 'tests/auth'],
    ['-t', 'tests/auth'],
    ['--dir', 'tests/auth'],
    ['.'],
    ['tests'],
    ['./tests/'],
    ['tests/auth/..'],
    ['../outside'],
    ['tests/auth/not-test.ts'],
    ['tests/auth/escape.test.ts'],
    ['tests/auth', 'tests/empty'],
    ['tests/auth', '--config', 'vitest.config.ts'],
    ['tests/auth', '--root', '.'],
    ['tests/auth', '--include', 'tests/**'],
    ['tests/auth', '--exclude', 'tests/**'],
    ['tests/auth', '--passWithNoTests'],
  ]) {
    const result = await finish(start(root, ['test', ...args]));
    expect(result.code, `${args.join(' ')}: ${result.output}`).not.toBe(0);
    expect(await marker(root)).toEqual([]);
  }
}, 30000);

it('runs exact files and directory boundaries, including multiple scopes and Vitest options', async () => {
  const root = await fixture();
  await symlink(
    join(root, 'tests/auth/main.test.ts'),
    join(root, 'tests/auth-extra/alias.test.ts'),
  );
  const file = await finish(
    start(root, ['test', 'tests/auth/main.test.ts', '-t', 'main', '--reporter', 'dot']),
  );
  expect(file.code, file.output).toBe(0);
  expect(await marker(root)).toEqual(['main']);
  await rm(join(root, 'marker'));
  const directories = await finish(start(root, ['test', 'tests/auth', 'compute/tests']));
  expect(directories.code, directories.output).toBe(0);
  expect(await marker(root)).toEqual(['main', 'prefix', 'worker']);
});

it('propagates a failing test', async () => {
  const root = await fixture();
  await writeFile(
    join(root, 'tests/auth/fail.test.ts'),
    "import { test, expect } from 'vitest'; test('fails', () => expect(1).toBe(2));\n",
  );
  const failed = await finish(start(root, ['test', 'tests/auth/fail.test.ts']));
  expect(failed.code, failed.output).not.toBe(0);
});

it('returns failure when interrupted and cleans its fixture group', async () => {
  const root = await fixture();
  await writeFile(
    join(root, 'tests/auth/wait.test.ts'),
    "import { test } from 'vitest'; test('waits', async () => { console.log('WAIT_READY'); await new Promise(resolve => setTimeout(resolve, 10000)); });\n",
  );
  const child = start(root, ['test', 'tests/auth/wait.test.ts'], {}, true);
  const finished = finish(child);
  try {
    let stdout = '';
    const signal = AbortSignal.timeout(10000);
    while (!stdout.includes('WAIT_READY'))
      stdout += (await once(child.stdout, 'data', { signal }))[0].toString();
    const exited = once(child, 'close', { signal: AbortSignal.timeout(10000) });
    child.kill('SIGTERM');
    await exited;
    const cancelled = await finished;
    expect(cancelled.code === 0 && cancelled.signal === null, cancelled.output).toBe(false);
  } finally {
    if (child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
      await finished;
      await expect
        .poll(() => {
          try {
            process.kill(-child.pid!, 0);
            return false;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
            return true;
          }
        })
        .toBe(true);
    }
  }
}, 30000);

it('allows an unscoped test run only in Actions while still enforcing explicit scopes there', async () => {
  const root = await fixture();
  const full = await finish(start(root, ['test'], { GITHUB_ACTIONS: 'true' }));
  expect(full.code, full.output).toBe(0);
  expect(await marker(root)).toEqual(['extra', 'main', 'prefix', 'worker']);
  await rm(join(root, 'marker'));
  const scoped = await finish(
    start(root, ['test', 'tests/auth/main.test.ts'], { GITHUB_ACTIONS: 'true' }),
  );
  expect(scoped.code, scoped.output).toBe(0);
  expect(await marker(root)).toEqual(['main']);
  await rm(join(root, 'marker'));
  const invalid = await finish(start(root, ['test', 'tests'], { GITHUB_ACTIONS: 'true' }));
  expect(invalid.code, invalid.output).not.toBe(0);
  expect(await marker(root)).toEqual([]);
});

it('runs the static sequence locally and gates the full sequence to Actions', async () => {
  const root = await fixture();
  const pkg = JSON.parse(await readFile(resolve('package.json'), 'utf8')) as {
    scripts: { check: string; 'check:static': string; 'check:static:base': string };
  };
  await writeFile(
    join(root, 'pnpm'),
    `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
const step = process.argv[2];
appendFileSync(process.env.MARKER, step + '\\n');
if (process.env.FAIL_AT === step) process.exit(9);
if (step === 'check:static:base') {
  const result = spawnSync(
    '/bin/sh', ['-c', ${JSON.stringify(pkg.scripts['check:static:base'])}],
    { stdio: 'inherit', env: process.env },
  );
  process.exit(result.status ?? 1);
}
`,
    { mode: 0o700 },
  );
  const command = (script: string, env: NodeJS.ProcessEnv) =>
    spawn('/bin/sh', ['-c', script], {
      cwd: root,
      env: {
        ...process.env,
        MARKER: join(root, 'marker'),
        PATH: `${root}:${process.env.PATH}`,
        GITHUB_ACTIONS: '',
        FAIL_AT: '',
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  const staticLocal = await finish(command(pkg.scripts['check:static'], {}));
  expect(staticLocal.code, staticLocal.output).toBe(0);
  expect(await readFile(join(root, 'marker'), 'utf8')).toBe(
    'check:static:base\nformat:check\ntypecheck\nlint\nguard\nbuild\n',
  );
  await rm(join(root, 'marker'));
  const staticFailure = await finish(command(pkg.scripts['check:static'], { FAIL_AT: 'lint' }));
  expect(staticFailure.code, staticFailure.output).not.toBe(0);
  expect(await readFile(join(root, 'marker'), 'utf8')).toBe(
    'check:static:base\nformat:check\ntypecheck\nlint\n',
  );
  await rm(join(root, 'marker'));
  const local = await finish(command(pkg.scripts.check, { CI: 'true' }));
  expect(local.code, local.output).not.toBe(0);
  expect(await marker(root)).toEqual([]);
  const actions = await finish(command(pkg.scripts.check, { GITHUB_ACTIONS: 'true' }));
  expect(actions.code, actions.output).toBe(0);
  expect(await readFile(join(root, 'marker'), 'utf8')).toBe(
    'check:static:base\nformat:check\ntypecheck\nlint\nguard\ntest\nbuild\ntest:smoke\n',
  );
  await rm(join(root, 'marker'));
  const fullStaticFailure = await finish(
    command(pkg.scripts.check, { GITHUB_ACTIONS: 'true', FAIL_AT: 'guard' }),
  );
  expect(fullStaticFailure.code, fullStaticFailure.output).not.toBe(0);
  expect(await readFile(join(root, 'marker'), 'utf8')).toBe(
    'check:static:base\nformat:check\ntypecheck\nlint\nguard\n',
  );
  await rm(join(root, 'marker'));
  const testFailure = await finish(
    command(pkg.scripts.check, { GITHUB_ACTIONS: 'true', FAIL_AT: 'test' }),
  );
  expect(testFailure.code, testFailure.output).not.toBe(0);
  expect(await readFile(join(root, 'marker'), 'utf8')).toBe(
    'check:static:base\nformat:check\ntypecheck\nlint\nguard\ntest\n',
  );
  await rm(join(root, 'marker'));
  const buildFailure = await finish(
    command(pkg.scripts.check, { GITHUB_ACTIONS: 'true', FAIL_AT: 'build' }),
  );
  expect(buildFailure.code, buildFailure.output).not.toBe(0);
  expect(await readFile(join(root, 'marker'), 'utf8')).toBe(
    'check:static:base\nformat:check\ntypecheck\nlint\nguard\ntest\nbuild\n',
  );
}, 20000);

it('auto-reuses a reachable local regression database without leaking private app settings', async () => {
  const root = await fixture();
  await writeFile(
    join(root, 'tests/auth/env-probe.test.ts'),
    `import { writeFileSync } from 'node:fs';
import { test } from 'vitest';
test('captures env', () => {
  writeFileSync(process.env.MARKER, JSON.stringify({
    testDb: process.env.MIO_TEST_DATABASE_URL ?? null,
    testRedis: process.env.MIO_TEST_REDIS_URL ?? null,
    authDb: process.env.MIO_AUTH_DATABASE_URL ?? null,
    authSecret: process.env.MIO_AUTH_SECRET ?? null,
  }));
});
`,
  );
  const regPass = 'c'.repeat(64);
  const server = createServer();
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', ok);
  });
  let port = 0;
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('missing port');
    port = addr.port;
    const expectedUrl = `postgresql://mio_regression:${regPass}@127.0.0.1:${port}/mio_regression_test`;
    const expectedRedisUrl = `redis://mio_regression:${regPass}@127.0.0.1:${port}`;
    await writeFile(
      join(root, '.env'),
      [
        'MIO_ENVIRONMENT=dev',
        'MIO_AUTH_SECRET=private-dev-secret-must-not-leak',
        `MIO_AUTH_DATABASE_URL=postgresql://mio:app-secret@127.0.0.1:${port}/mio_dev`,
        `MIO_LOCAL_POSTGRES_PORT=${port}`,
        `MIO_LOCAL_REDIS_PORT=${port}`,
        `MIO_LOCAL_REGRESSION_PASSWORD=${regPass}`,
        `MIO_TEST_DATABASE_URL=${expectedUrl}`,
      ].join('\n') + '\n',
      { mode: 0o600 },
    );
    const detected = await finish(
      start(root, ['test', 'tests/auth/env-probe.test.ts'], {
        MIO_TEST_DATABASE_URL: '',
        MIO_TEST_REDIS_URL: '',
      }),
    );
    expect(detected.code, detected.output).toBe(0);
    expect(JSON.parse(await readFile(join(root, 'marker'), 'utf8'))).toEqual({
      testDb: expectedUrl,
      testRedis: expectedRedisUrl,
      authDb: null,
      authSecret: null,
    });

    const explicit = await finish(
      start(root, ['test', 'tests/auth/env-probe.test.ts'], {
        MIO_TEST_DATABASE_URL: 'postgresql://explicit@127.0.0.1:5432/custom_test',
      }),
    );
    expect(explicit.code, explicit.output).toBe(0);
    expect(JSON.parse(await readFile(join(root, 'marker'), 'utf8')).testDb).toBe(
      'postgresql://explicit@127.0.0.1:5432/custom_test',
    );
  } finally {
    await new Promise<void>((ok) => server.close(() => ok()));
  }

  // Closed port falls back cleanly without injecting an unreachable URL.
  const closed = await finish(
    start(root, ['test', 'tests/auth/env-probe.test.ts'], { MIO_TEST_DATABASE_URL: '' }),
  );
  expect(closed.code, closed.output).toBe(0);
  expect(JSON.parse(await readFile(join(root, 'marker'), 'utf8')).testDb).toBeNull();

  // Tampered regression target fails closed instead of silently pointing at mio_dev.
  await writeFile(
    join(root, '.env'),
    `MIO_ENVIRONMENT=dev\nMIO_LOCAL_POSTGRES_PORT=${port}\nMIO_LOCAL_REGRESSION_PASSWORD=${regPass}\nMIO_TEST_DATABASE_URL=postgresql://mio:bad@127.0.0.1:${port}/mio_dev\n`,
    { mode: 0o600 },
  );
  const tampered = await finish(
    start(root, ['test', 'tests/auth/env-probe.test.ts'], { MIO_TEST_DATABASE_URL: '' }),
  );
  expect(tampered.code).not.toBe(0);
  expect(tampered.output).toContain('LOCAL_REGRESSION_TARGET');
}, 30000);

it('rejects ci-group outside Actions and on missing, unknown or extra arguments', async () => {
  const root = await fixture();
  const nonActions = await finish(start(root, ['ci-group', 'harness'], { CI: 'true' }));
  expect(nonActions.code, nonActions.output).not.toBe(0);
  expect(nonActions.output).toContain('CHECK_CI_ONLY');
  expect(await marker(root)).toEqual([]);

  for (const args of [
    [],
    ['unknown'],
    ['harness', 'extra'],
    ['service'],
    ['service', 'unknown'],
    ['service', 'harness'],
    ['service', 'toString'],
    ['service', 'media', 'extra'],
    ['service', '--include', 'tests/**'],
    ['--config', 'vitest.config.ts'],
  ]) {
    const result = await finish(start(root, ['ci-group', ...args], { GITHUB_ACTIONS: 'true' }));
    expect(result.code, `${args.join(' ')}: ${result.output}`).not.toBe(0);
    expect(result.output).toContain('CI_GROUP');
    expect(await marker(root)).toEqual([]);
  }
}, 20000);

it('partitions discovered tests exactly once across harness and the four service shards', async () => {
  const root = await fixture();
  const directories = {
    harness: ['tests/harness', 'tests/environment'],
    creation: ['tests/canvas/nested', 'tests/generations', 'tests/drama', 'tests/prompts'],
    media: [
      'tests/compute',
      'tests/integrations',
      'tests/assets',
      'tests/materials',
      'tests/audio',
      'tests/migration',
      'tests/personal-library',
      'tests/asset-library',
    ],
    accounts: [
      'tests/new-domain',
      'tests/canvas-extra',
      'tests/environment-extra',
      'tests/compute-extra',
      'tests/foundation-extra',
      'compute/tests-extra',
    ],
    artifacts: ['tests/foundation', 'tests/packaging'],
  };
  await writeFile(
    join(root, 'vitest.config.ts'),
    "export default { test: { include: ['tests/**/*.test.ts', 'compute/**/*.test.ts'] } };\n",
  );
  await Promise.all(
    Object.values(directories)
      .flat()
      .map(async (directory) => {
        await mkdir(join(root, directory), { recursive: true });
        await writeFile(join(root, directory, 'suite.test.ts'), markerTest(directory));
      }),
  );
  const expected = {
    ...directories,
    accounts: [...directories.accounts, 'main', 'prefix', 'extra'],
    media: [...directories.media, 'worker'],
  };
  const allExpected = Object.values(expected).flat().sort();
  const covered: string[] = [];
  for (const [partition, markers] of Object.entries(expected)) {
    const harness = partition === 'harness';
    const args = harness ? ['ci-group', 'harness'] : ['ci-group', 'service', partition];
    const run = await finish(start(root, args, { GITHUB_ACTIONS: 'true' }));
    expect(run.code, run.output).toBe(0);
    const observed = await marker(root);
    expect(observed).toEqual([...markers].sort());
    expect(run.output).toContain(
      JSON.stringify({
        group: harness ? 'harness' : 'service',
        ...(harness ? {} : { shard: partition }),
        selected: markers.length,
        complement: allExpected.length - markers.length,
        total: allExpected.length,
      }),
    );
    covered.push(...observed);
    await rm(join(root, 'marker'));
  }
  expect(covered.sort()).toEqual(allExpected);
}, 30000);

it('rejects an empty service shard even when its directory exists', async () => {
  const root = await fixture();
  await mkdir(join(root, 'tests/canvas'));
  await writeFile(join(root, 'tests/canvas/helper.ts'), markerTest('not discovered'));
  const empty = await finish(
    start(root, ['ci-group', 'service', 'creation'], { GITHUB_ACTIONS: 'true' }),
  );
  expect(empty.code, empty.output).not.toBe(0);
  expect(empty.output).toContain('CI_GROUP: no tests found for group service creation');
  expect(await marker(root)).toEqual([]);
});

it('retains distinct Vitest projects that discover the same canonical test file', async () => {
  const root = await fixture();
  await writeFile(
    join(root, 'vitest.config.ts'),
    `export default { test: { projects: [
  { test: { name: 'first', include: ['tests/auth/main.test.ts'] } },
  { test: { name: 'second', include: ['tests/auth/main.test.ts'] } },
] } };\n`,
  );
  const result = await finish(
    start(root, ['ci-group', 'service', 'accounts'], { GITHUB_ACTIONS: 'true' }),
  );
  expect(result.code, result.output).toBe(0);
  expect(await marker(root)).toEqual(['main', 'main']);
});

it('rejects canonical aliases duplicated within a Vitest project', async () => {
  const root = await fixture();
  await symlink('main.test.ts', join(root, 'tests/auth/alias.test.ts'));
  const result = await finish(
    start(root, ['ci-group', 'service', 'accounts'], { GITHUB_ACTIONS: 'true' }),
  );
  expect(result.code, result.output).not.toBe(0);
  expect(result.output).toContain('CI_GROUP: duplicate test specification:');
  expect(await marker(root)).toEqual([]);
});

it('propagates a business test failure from the selected shard', async () => {
  const root = await fixture();
  await mkdir(join(root, 'tests/new-domain'));
  await writeFile(
    join(root, 'tests/new-domain/failing.test.ts'),
    "import { expect, test } from 'vitest'; test('fails in the accounts shard', () => expect(1).toBe(2));\n",
  );
  const otherShard = await finish(
    start(root, ['ci-group', 'service', 'media'], { GITHUB_ACTIONS: 'true' }),
  );
  expect(otherShard.code, otherShard.output).toBe(0);
  expect(await marker(root)).toEqual(['worker']);
  await rm(join(root, 'marker'));
  const failed = await finish(
    start(root, ['ci-group', 'service', 'accounts'], { GITHUB_ACTIONS: 'true' }),
  );
  expect(failed.code, failed.output).not.toBe(0);
  expect(failed.output).toContain('fails in the accounts shard');
});
