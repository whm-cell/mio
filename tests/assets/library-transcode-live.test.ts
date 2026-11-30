import { randomUUID } from 'node:crypto';
import { COMPUTE_PROFILE } from '@mio/compute-contracts';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { readComputeConfig } from '../../src/compute/config.ts';
import { readGenerationConfig } from '../../src/generations/config.ts';
import { readProviderConfig } from '../../src/providers/config.ts';
import {
  assertLibraryTranscodeQueuesIdle,
  assertLibraryTranscodeLiveAttempt,
  libraryTranscodeLiveEnvironment,
} from './library-transcode-live-support.ts';

it.each(['SIGTERM', 'SIGINT'] as const)(
  'drains both managed children on parent-only %s',
  async (signal) => {
    // Launch only local timer processes; no dev configuration or middleware is accessed.
    const source = [
      "import {spawn} from 'node:child_process';",
      "import {once} from 'node:events';",
      "import {setTimeout as delay} from 'node:timers/promises';",
      'import {createLibraryTranscodeLiveWorkerStop} from ' +
        JSON.stringify(new URL('./library-transcode-live-support.ts', import.meta.url).href) +
        ';',
      'import {installRetainedDevProbeInterrupt} from ' +
        JSON.stringify(new URL('../support/local-dev-live.ts', import.meta.url).href) +
        ';',
      "const children = [0,1].map(() => spawn(process.execPath,['-e',\"setInterval(()=>{},1000);process.once('SIGTERM',()=>setTimeout(()=>process.exit(0),150));process.send('ready');\"],{stdio:['ignore','ignore','ignore','ipc']}));",
      "const stops = children.map(child=>createLibraryTranscodeLiveWorkerStop(()=>child,()=>{throw new Error('FORCED_STOP');}));",
      'const stopAll=async()=>{await Promise.all(stops.map(stop=>stop()));};',
      'const interrupt = installRetainedDevProbeInterrupt(stopAll);',
      "await Promise.all(children.map(child=>once(child,'message')));",
      'process.send({ready:true,pids:children.map(child=>child.pid)});',
      'try{await delay(10000,undefined,{signal:interrupt.signal});}catch{}',
      'finally{await stopAll();await interrupt.close();process.send({signal:interrupt.signalName,codes:children.map(child=>child.exitCode),closed:children.map(child=>child.exitCode!==null||child.signalCode!==null)});process.disconnect();}',
    ].join('\n');
    const fixture = spawn(process.execPath, ['--input-type=module', '-e', source], {
      cwd: tmpdir(),
      env: { PATH: process.env.PATH },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const messages: { ready?: boolean; pids?: number[]; signal?: string; closed?: boolean[] }[] =
      [];
    fixture.on('message', (message) => messages.push(message as (typeof messages)[number]));
    const exited = once(fixture, 'exit', { signal: AbortSignal.timeout(5000) });
    try {
      await once(fixture, 'message', { signal: AbortSignal.timeout(5000) });
      expect(messages[0]?.ready).toBe(true);
      fixture.kill(signal);
      const [code] = await exited;
      expect(code).toBe(0);
      expect(messages.at(-1)).toMatchObject({ signal, codes: [0, 0], closed: [true, true] });
    } finally {
      if (fixture.exitCode === null && fixture.signalCode === null) fixture.kill('SIGKILL');
      for (const pid of messages[0]?.pids ?? []) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
    }
  },
);

it('exits the actual entry without opt-in before accessing dev or launching a Worker', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./library-transcode-live.ts', import.meta.url))],
    {
      cwd: tmpdir(),
      env: { PATH: process.env.PATH },
      encoding: 'utf8',
      timeout: 10000,
    },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('LIBRARY_TRANSCODE_LIVE_REQUIRES_EXPLICIT_TEST_ENV');
  expect(result.stdout).toBe('');
});

it('keeps upload compute disabled, preserves existing A broker identity and omits supplier executors', () => {
  const runtime = {
    DSH_HOME: '/tmp/live-dsh',
    DSH_AGENTS_HOME: '/tmp/live-dsh/agents',
    MIO_ASSETS_DATABASE_URL: 'postgresql://assets:unused@127.0.0.1:55432/mio_assets_dev',
    MIO_COMPUTE_ENABLED: 'true',
    MIO_GENERATIONS_ENABLED: 'true',
    MIO_PERSONAL_LIBRARY_ENABLED: 'true',
    MIO_PROVIDERS_DATABASE_URL: 'postgresql://provider.invalid/unused',
    MIO_PROVIDERS_MASTER_KEY: 'unused',
    RABBITMQ_URL: 'amqp://mio-dev-a:unused@127.0.0.1:56720/mio-dev',
    MIO_COMPUTE_BROKER_USER: 'mio-dev-a',
    MIO_COMPUTE_EXPECTED_RESULT_USER: 'mio-dev-b',
  };
  const env = libraryTranscodeLiveEnvironment(runtime, {});
  expect(env.MIO_ASSETS_DATABASE_URL).toBe(runtime.MIO_ASSETS_DATABASE_URL);
  expect(readComputeConfig(env)).toBeUndefined();
  expect(readGenerationConfig(env)).toBeUndefined();
  expect(readProviderConfig(env)).toBeUndefined();
  expect(env.MIO_PERSONAL_LIBRARY_ENABLED).toBeUndefined();
  env.MIO_COMPUTE_ENABLED = 'true';
  expect(readComputeConfig(env)).toMatchObject({
    brokerURL: runtime.RABBITMQ_URL,
    brokerUser: 'mio-dev-a',
    expectedResultUser: 'mio-dev-b',
  });
  expect(() => libraryTranscodeLiveEnvironment({ ...runtime, RABBITMQ_URL: '' }, {})).toThrow(
    'LIVE_COMPUTE_CONFIG_REQUIRED',
  );
});

it('rejects missing topology, pending deliveries and existing consumers before running dev work', () => {
  const queues = [
    { name: 'mio.compute.commands.v1', messages: 0, consumers: 0 },
    { name: 'mio.compute.results.v1', messages: 0, consumers: 0 },
  ];
  expect(() => assertLibraryTranscodeQueuesIdle(queues)).not.toThrow();
  expect(() => assertLibraryTranscodeQueuesIdle([])).toThrow('LIVE_COMPUTE_QUEUES_REQUIRED');
  for (const busy of [
    [...queues, { name: 'mio.compute.media.encode.v2', messages: 1, consumers: 0 }],
    [...queues, { name: 'mio.compute.media.encode.v2', messages: 0, consumers: 1 }],
  ])
    expect(() => assertLibraryTranscodeQueuesIdle(busy)).toThrow('LIVE_COMPUTE_MUST_BE_IDLE');
});

it.each([
  ['--save-large-output', 'extra'],
  ['--unknown'],
  ['--resume-large-output'],
  ['--resume-large-output', 'file', 'extra'],
  ['--save-large-output=1'],
  ['--save-large-output', '--save-large-output'],
])(
  'rejects unsupported opted-in invocation %j before loading dev or launching a child',
  (...args) => {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./library-transcode-live.ts', import.meta.url)), ...args],
      {
        cwd: tmpdir(),
        env: { PATH: process.env.PATH, MIO_RUN_LIBRARY_TRANSCODE_LIVE: 'yes' },
        encoding: 'utf8',
        timeout: 10000,
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('LIVE_ARGUMENTS');
    expect(result.stdout).toBe('');
  },
);

it('requires the explicit opt-in even for the large-output save scenario', () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./library-transcode-live.ts', import.meta.url)), '--save-large-output'],
    {
      cwd: tmpdir(),
      env: { PATH: process.env.PATH },
      encoding: 'utf8',
      timeout: 10000,
    },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('LIBRARY_TRANSCODE_LIVE_REQUIRES_EXPLICIT_TEST_ENV');
  expect(result.stdout).toBe('');
});

it('rejects a retained report outside the owned dev probe root before loading environment', () => {
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL('./library-transcode-live.ts', import.meta.url)),
      '--resume-large-output',
      '/tmp/unrelated-report.json',
    ],
    {
      cwd: tmpdir(),
      env: { PATH: process.env.PATH, MIO_RUN_LIBRARY_TRANSCODE_LIVE: 'yes' },
      encoding: 'utf8',
      timeout: 10000,
    },
  );
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    ok: false,
    phase: 'resume-validation',
    errorCode: 'LIVE_RESUME_REPORT_TARGET',
  });
});

it('binds a retained succeeded journal to the admitted task, full input and measured output', () => {
  const assetId = randomUUID();
  const command = {
    version: 1,
    type: 'transcode.request',
    messageId: randomUUID(),
    jobId: randomUUID(),
    attemptId: randomUUID(),
    attempt: 1,
    profile: COMPUTE_PROFILE,
    input: {
      assetId,
      key: 'mio/raw/' + assetId + '/' + randomUUID(),
      sizeBytes: 1000,
      etag: '"raw-etag"',
    },
  };
  const proof = {
    jobId: command.jobId,
    attempt: 1,
    attemptId: command.attemptId,
    commandId: command.messageId,
    input: command.input,
    outputSize: 20971521,
    outputSha256: 'a'.repeat(64),
  };
  const row = {
    phase: 'succeeded',
    attempt_id: command.attemptId,
    command_id: command.messageId,
    command_json: JSON.stringify(command),
    output_size: proof.outputSize,
    output_sha256: proof.outputSha256,
  };
  expect(() => assertLibraryTranscodeLiveAttempt([row], command, proof)).not.toThrow();
  const foreignAsset = randomUUID();
  for (const changed of [
    { ...command, jobId: randomUUID() },
    { ...command, attempt: 2 },
    {
      ...command,
      input: {
        ...command.input,
        assetId: foreignAsset,
        key: 'mio/raw/' + foreignAsset + '/' + randomUUID(),
      },
    },
  ])
    expect(() =>
      assertLibraryTranscodeLiveAttempt(
        [{ ...row, command_json: JSON.stringify(changed) }],
        command,
        proof,
      ),
    ).toThrow();
  for (const changed of [
    { ...row, output_size: proof.outputSize + 1 },
    { ...row, output_sha256: 'b'.repeat(64) },
    { ...row, attempt_id: randomUUID() },
    { ...row, command_id: randomUUID() },
    { ...row, phase: 'uploading' },
  ])
    expect(() => assertLibraryTranscodeLiveAttempt([changed], command, proof)).toThrow();
  expect(() => assertLibraryTranscodeLiveAttempt([row, row], command, proof)).toThrow();
  expect(() =>
    assertLibraryTranscodeLiveAttempt([row], command, {
      ...proof,
      input: { ...proof.input, etag: 'changed' },
    }),
  ).toThrow();
});
