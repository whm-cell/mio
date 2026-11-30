import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { evidence, login, probeCode, readLoginFile } from './drama-live-http.ts';
import { makeFixture, verifyEditing } from './drama-live-render.ts';
import { withDevCandidate } from './drama-live-runtime.ts';
import { runWorkflow } from './drama-live-workflow.ts';

const usage =
  'MIO_RUN_LIVE_DRAMA=yes node scripts/service/probe-drama-live.ts --task TASK_ID --dev-root PERSISTENT_DEV_CHECKOUT --login-file PRIVATE_LOGIN_JSON';

async function currentCandidate(taskId: string, workspace: string) {
  assert(/^[a-z0-9][a-z0-9-]{0,127}$/.test(taskId), 'DRAMA_PROBE_TASK_ID');
  const taskDirectory = join(workspace, '.work', 'tasks', taskId);
  const state = JSON.parse(await readFile(join(taskDirectory, 'state.json'), 'utf8')) as {
    workspace: string;
    plan: { id: string };
    stage: string;
    contractRevision: number;
    checkpoint?: { candidate?: { commit: string; contractRevision: number } };
  };
  const candidate = state.checkpoint?.candidate;
  assert(
    state.workspace === workspace &&
      state.plan.id === taskId &&
      state.stage === 'C1_EVIDENCE_PENDING' &&
      candidate &&
      candidate.contractRevision === state.contractRevision,
    'DRAMA_PROBE_CANDIDATE_REQUIRED',
  );
  const git = (args: string[]) =>
    execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  assert(git(['rev-parse', 'HEAD']).trim() === candidate.commit, 'DRAMA_PROBE_CANDIDATE_CHANGED');
  assert(
    git(['status', '--porcelain=v1', '-z', '--untracked-files=all']).length === 0,
    'DRAMA_PROBE_DIRTY_CANDIDATE',
  );
  return { candidate, taskDirectory };
}

async function main() {
  const { values } = parseArgs({
    options: {
      task: { type: 'string' },
      'dev-root': { type: 'string' },
      'login-file': { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  assert(
    values.task && values['dev-root'] && values['login-file'],
    'DRAMA_PROBE_ARGUMENTS_REQUIRED',
  );
  const workspace = await realpath('.');
  const devRoot = await realpath(values['dev-root']);
  const { candidate, taskDirectory } = await currentCandidate(values.task, workspace);
  const credentials = await readLoginFile(resolve(values['login-file']));
  const parent = join(taskDirectory, 'live-drama');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const directory = join(parent, randomUUID());
  await mkdir(directory, { mode: 0o700 });
  const record = evidence(directory);
  record('candidate', {
    ...candidate,
    taskId: values.task,
    environment: 'persistent-dev',
  });
  console.log(`Drama live evidence in ${directory}`);
  try {
    const fixture = await makeFixture(directory, record);
    await withDevCandidate(devRoot, directory, record, credentials.email, async (origin, pools) => {
      const identity = await login(origin, credentials, record);
      const context = { ...identity, ...pools, directory, record };
      const workflow = await runWorkflow(context, fixture);
      await verifyEditing(context, workflow);
    });
    const log = await readFile(join(directory, 'observations.jsonl'), 'utf8');
    const failures = log
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { event: string })
      .filter(({ event }) => event === 'step-failed').length;
    record('probe-finished', {
      failures,
      jianyingDesktop: 'pending-manual-frontend-integration',
    });
    if (failures) process.exitCode = 1;
  } catch (error) {
    const code = probeCode(error);
    record('probe-stopped', { code });
    throw new Error(code);
  }
}

if (process.env.MIO_RUN_LIVE_DRAMA !== 'yes') {
  console.error(usage);
  process.exitCode = 1;
} else {
  try {
    await main();
  } catch (error) {
    console.error(probeCode(error));
    process.exitCode = 1;
  }
}
