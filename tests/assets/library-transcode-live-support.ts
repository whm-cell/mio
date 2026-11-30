import assert from 'node:assert/strict';
import { parseComputeCommandV1 } from '@mio/compute-contracts';
import type { ComputeCommandV1 } from '@mio/compute-contracts';
import type { ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { epochMs } from '@mio/foundation/time';
import { personalLibraryLiveEnvironment } from './personal-live-targets.ts';

export function libraryTranscodeLiveEnvironment(
  runtime: NodeJS.ProcessEnv & { DSH_HOME: string; DSH_AGENTS_HOME: string },
  host: NodeJS.ProcessEnv,
) {
  const env = personalLibraryLiveEnvironment(runtime, host);
  delete env.MIO_PERSONAL_LIBRARY_ENABLED;
  for (const key of [
    'RABBITMQ_URL',
    'MIO_COMPUTE_BROKER_USER',
    'MIO_COMPUTE_EXPECTED_RESULT_USER',
  ]) {
    assert(runtime[key], 'LIVE_COMPUTE_CONFIG_REQUIRED');
    env[key] = runtime[key];
  }
  // The first upload runs with compute disabled; enabling it requires a profile restart.
  return env;
}

export interface LiveQueue {
  name: string;
  messages: number;
  consumers: number;
}

export function createLibraryTranscodeLiveWorkerStop(
  current: () => ChildProcess | undefined,
  onForcedStop: () => void,
) {
  let stopping: Promise<void> | undefined;
  return (): Promise<void> => {
    if (stopping) return stopping;
    const worker = current();
    if (!worker || worker.exitCode !== null || worker.signalCode !== null) return Promise.resolve();
    stopping = (async () => {
      worker.kill('SIGTERM');
      const deadline = epochMs() + 15000;
      while (worker.exitCode === null && worker.signalCode === null && epochMs() < deadline)
        await delay(100);
      if (worker.exitCode === null && worker.signalCode === null) {
        worker.kill('SIGKILL');
        onForcedStop();
        throw new Error('LIVE_WORKER_STOP_UNKNOWN');
      }
    })();
    return stopping;
  };
}

export function assertLibraryTranscodeQueuesIdle(queues: LiveQueue[]) {
  assert(
    ['mio.compute.commands.v1', 'mio.compute.results.v1'].every((name) =>
      queues.some((queue) => queue.name === name),
    ),
    'LIVE_COMPUTE_QUEUES_REQUIRED',
  );
  assert(
    queues.every((queue) => queue.messages === 0 && queue.consumers === 0),
    'LIVE_COMPUTE_MUST_BE_IDLE',
  );
}

/** Join the retained Worker record to the exact admitted task and measured original. */
export function assertLibraryTranscodeLiveAttempt(
  rows: readonly Record<string, unknown>[],
  frozenCommand: unknown,
  proof: {
    jobId: string;
    attempt: number;
    attemptId: string;
    commandId: string;
    input: ComputeCommandV1['input'];
    outputSize: number;
    outputSha256: string;
  },
) {
  assert.equal(rows.length, 1, 'LIVE_SINGLE_WORKER_ATTEMPT');
  const row = rows[0]!;
  assert.equal(row.phase, 'succeeded', 'LIVE_WORKER_ATTEMPT_PHASE');
  assert.equal(typeof row.command_json, 'string', 'LIVE_WORKER_COMMAND_JSON');
  const raw = JSON.parse(row.command_json as string) as unknown;
  const command = parseComputeCommandV1(raw);
  const expected = parseComputeCommandV1(frozenCommand);
  assert.deepEqual(raw, frozenCommand, 'LIVE_WORKER_COMMAND_SNAPSHOT');
  assert.equal(command.jobId, proof.jobId, 'LIVE_WORKER_JOB_IDENTITY');
  assert.equal(command.attempt, proof.attempt, 'LIVE_WORKER_ATTEMPT_IDENTITY');
  assert.equal(command.attemptId, proof.attemptId, 'LIVE_WORKER_ATTEMPT_TOKEN');
  assert.equal(command.messageId, proof.commandId, 'LIVE_WORKER_COMMAND_IDENTITY');
  assert.equal(row.attempt_id, expected.attemptId, 'LIVE_WORKER_JOURNAL_ATTEMPT');
  assert.equal(row.command_id, expected.messageId, 'LIVE_WORKER_JOURNAL_COMMAND');
  assert.deepEqual(command.input, proof.input, 'LIVE_WORKER_INPUT_SNAPSHOT');
  assert.equal(row.output_size, proof.outputSize, 'LIVE_WORKER_OUTPUT_SIZE');
  assert.equal(row.output_sha256, proof.outputSha256, 'LIVE_WORKER_OUTPUT_SHA256');
}
