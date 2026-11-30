import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, open, readFile, writeFile, realpath, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { createId, isUuidV4 } from '@mio/foundation/identifiers';
import { epochMs, utcISOString } from '@mio/foundation/time';
import { localWorkerEnvironment } from '../../scripts/service/local-compute-environment.ts';
import { checkAssetLibrarySchema } from '../../src/asset-library/schema.ts';
import { checkComputeSchema } from '../../src/compute/schema.ts';
import { checkPersonalLibrarySchema } from '../../src/asset-library/personal-schema.ts';
import { MAX_PERSONAL_UPLOAD_BYTES } from '../../src/asset-library/personal-upload-files.ts';
import {
  authenticateOrCreateRetainedDevOwner,
  createPersistentDevProfileController,
  preparePersistentDevEnvironment,
  installRetainedDevProbeInterrupt,
  parseLiveAuthInput,
} from '../support/local-dev-live.ts';
import {
  personalLibraryLiveBrowserOrigin,
  personalLibraryLiveTargets,
} from './personal-live-targets.ts';
import {
  assertLibraryTranscodeQueuesIdle,
  assertLibraryTranscodeLiveAttempt,
  libraryTranscodeLiveEnvironment,
  createLibraryTranscodeLiveWorkerStop,
} from './library-transcode-live-support.ts';
import type { LiveQueue } from './library-transcode-live-support.ts';

// Retained implementation feedback only. No supplier calls, migrations, queue purges or volume replacement.
if (process.env.MIO_RUN_LIBRARY_TRANSCODE_LIVE !== 'yes')
  throw new Error('LIBRARY_TRANSCODE_LIVE_REQUIRES_EXPLICIT_TEST_ENV');
const resuming = process.argv[2] === '--resume-large-output';
const large = resuming || process.argv[2] === '--save-large-output';
if (process.argv.length !== (resuming ? 4 : large ? 3 : 2)) throw new Error('LIVE_ARGUMENTS');
const outputLimit = (large ? 32 : 8) * 1024 * 1024;

type Job = {
  jobId: string;
  requestId: string;
  status: string;
  attempt: number;
  resultAssetId: string | null;
  errorCode: string | null;
};
type FileView = {
  kind: 'file';
  libraryItemId: string;
  folderId: string | null;
  assetId: string;
  name: string;
  revision: string;
  size: number;
};
type HistoryItem = {
  historyId: string;
  assetId: string;
  revision: string;
  completedAt: string | null;
  source: { sourceName?: string };
  original: { sizeBytes: number; downloadUrl: string | null };
};
let phase = 'environment';
let reportPath: string | undefined;
let pool: Pool | undefined;
let runtime: Awaited<ReturnType<typeof createPersistentDevProfileController>> | undefined;
let worker: ChildProcess | undefined;
let workerLog: FileHandle | undefined;
const report: Record<string, unknown> = {
  startedAt: utcISOString(),
  environment: 'mio_dev',
  implementationOnly: true,
  scenario: large ? 'save-large-output' : 'small-transcode',
  ok: false,
};
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const save = async () => {
  if (reportPath)
    await writeFile(reportPath, JSON.stringify({ ...report, phase }, null, 2) + '\n', {
      mode: 0o600,
    });
};
const stopWorker = createLibraryTranscodeLiveWorkerStop(
  () => worker,
  () => {
    report.workerForcedStop = true;
  },
);
let stoppingProfile: Promise<void> | undefined;
const stopProfile = () => {
  if (!runtime) return Promise.resolve();
  return (stoppingProfile ??= runtime.stop());
};
const interrupt = installRetainedDevProbeInterrupt(async () => {
  const closed = await Promise.allSettled([stopProfile(), stopWorker()]);
  if (closed.some((entry) => entry.status === 'rejected'))
    throw new Error('LIVE_CHILD_STOP_UNKNOWN');
});
const requestSignal = (milliseconds: number) =>
  AbortSignal.any([interrupt.signal, AbortSignal.timeout(milliseconds)]);
const startProfile = async () => {
  interrupt.signal.throwIfAborted();
  await stopProfile();
  interrupt.signal.throwIfAborted();
  stoppingProfile = undefined;
  await runtime!.start();
  interrupt.signal.throwIfAborted();
};
try {
  let retained:
    | {
        directory: string;
        ownerId: string;
        sourceAssetId: string;
        job: Job;
        login: { kind: 'login'; email: string; password: string };
        sample: unknown;
      }
    | undefined;
  if (resuming) {
    phase = 'resume-validation';
    const requested = resolve(process.argv[3]!);
    const root = resolve('.runtime/dev/library-transcode-probes');
    assert(
      requested.startsWith(root + sep) && basename(requested) === 'report.json',
      'LIVE_RESUME_REPORT_TARGET',
    );
    const actual = await realpath(requested);
    assert(
      actual.startsWith((await realpath(root)) + sep) && basename(actual) === 'report.json',
      'LIVE_RESUME_REPORT_TARGET',
    );
    assert((await stat(actual)).size <= 32768, 'LIVE_RESUME_REPORT_SIZE');
    const content = await readFile(actual);
    assert(content.length <= 32768, 'LIVE_RESUME_REPORT_SIZE');
    const previous = JSON.parse(content.toString('utf8')) as {
      scenario?: unknown;
      resourcesClosed?: unknown;
      ownerId?: unknown;
      sourceAssetId?: unknown;
      job?: unknown;
      sample?: unknown;
    };
    assert(
      previous.scenario === 'save-large-output' && previous.resourcesClosed === true,
      'LIVE_RESUME_REPORT_STATE',
    );
    assert(
      typeof previous.ownerId === 'string' &&
        previous.ownerId.length > 0 &&
        previous.ownerId.length <= 128,
      'LIVE_RESUME_OWNER',
    );
    assert(
      typeof previous.sourceAssetId === 'string' && isUuidV4(previous.sourceAssetId),
      'LIVE_RESUME_SOURCE',
    );
    assert(previous.job && typeof previous.job === 'object', 'LIVE_RESUME_JOB');
    const job = previous.job as Partial<Job>;
    assert(
      typeof job.jobId === 'string' &&
        isUuidV4(job.jobId) &&
        typeof job.requestId === 'string' &&
        isUuidV4(job.requestId) &&
        job.status === 'succeeded' &&
        typeof job.resultAssetId === 'string' &&
        isUuidV4(job.resultAssetId) &&
        typeof job.attempt === 'number' &&
        Number.isInteger(job.attempt) &&
        job.attempt >= 1 &&
        job.attempt <= 3 &&
        job.errorCode === null,
      'LIVE_RESUME_JOB',
    );
    const login = await parseLiveAuthInput(resolve(dirname(actual), 'account.json'));
    assert(login.kind === 'login' && login.apiKey === undefined, 'LIVE_RESUME_LOGIN_ONLY');
    retained = {
      directory: dirname(actual),
      ownerId: previous.ownerId,
      sourceAssetId: previous.sourceAssetId,
      job: {
        jobId: job.jobId,
        requestId: job.requestId,
        status: job.status,
        attempt: job.attempt,
        resultAssetId: job.resultAssetId,
        errorCode: null,
      },
      login: { kind: 'login', email: login.email, password: login.password },
      sample: previous.sample,
    };
    report.resumedFrom = actual;
    report.baseReportSha256 = digest(content);
  }
  const dev = await preparePersistentDevEnvironment([]);
  interrupt.signal.throwIfAborted();
  const env = libraryTranscodeLiveEnvironment(dev.runtimeEnv, dev.host);
  if (large) env.MIO_PERSONAL_LIBRARY_ENABLED = 'true';
  const { assets } = personalLibraryLiveTargets(
    dev.databaseUrl,
    env.MIO_ASSETS_DATABASE_URL,
    Number(dev.values.MIO_LOCAL_POSTGRES_PORT),
  );
  const browserOrigin = personalLibraryLiveBrowserOrigin(dev.values.MIO_AUTH_ALLOWED_ORIGINS);
  const runId = createId();
  const directory = resolve('.runtime/dev/library-transcode-probes', runId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  reportPath = resolve(directory, 'report.json');
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
  const dirty = spawnSync('git', ['status', '--porcelain'], { encoding: 'utf8' });
  assert(head.status === 0 && dirty.status === 0, 'LIVE_GIT');
  report.runId = runId;
  report.code = {
    commit: head.stdout.trim(),
    dirty: dirty.stdout.length > 0,
    probeSha256: digest(await readFile(import.meta.filename)),
    pluginSha256: digest(await readFile('dist/plugin.js')),
    workerSha256: digest(await readFile('compute/dist/main.js')),
  };
  await save();
  phase = 'preflight';
  pool = new Pool({
    connectionString: assets.href,
    max: 1,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
    options: '-c default_transaction_read_only=on',
  });
  pool.on('error', () => {
    report.databaseConnectionError = true;
  });
  await checkAssetLibrarySchema(pool);
  await checkComputeSchema(pool);
  if (large) await checkPersonalLibrarySchema(pool);
  const checkRetainedJob = async () => {
    assert(retained, 'LIVE_RESUME_JOB');
    const row = await pool!.query(
      "SELECT 1 FROM mio_compute_jobs WHERE id=$1 AND owner_id=$2 AND input_asset_id=$3 AND result_asset_id=$4 AND request_id=$5 AND state='succeeded' AND attempt=$6 AND error_code IS NULL",
      [
        retained.job.jobId,
        retained.ownerId,
        retained.sourceAssetId,
        retained.job.resultAssetId,
        retained.job.requestId,
        retained.job.attempt,
      ],
    );
    assert.equal(row.rowCount, 1, 'LIVE_RESUME_JOB_SNAPSHOT');
  };
  if (retained) {
    await checkRetainedJob();
    assert.equal(
      (
        await pool.query('SELECT 1 FROM mio_personal_items WHERE owner_id=$1 LIMIT 1', [
          retained.ownerId,
        ])
      ).rowCount,
      0,
      'LIVE_RESUME_PERSONAL_MUST_BE_EMPTY',
    );
  }
  assert.equal(
    (
      await pool.query(
        "SELECT 1 FROM mio_compute_jobs WHERE state NOT IN ('succeeded','failed') UNION ALL SELECT 1 FROM mio_media_jobs WHERE state NOT IN ('succeeded','failed','cancelled') LIMIT 1",
      )
    ).rowCount,
    0,
    'LIVE_EXISTING_COMPUTE_PENDING',
  );
  assert.equal(
    (await pool.query('SELECT 1 FROM mio_asset_derivative_intents WHERE job_id IS NULL LIMIT 1'))
      .rowCount,
    0,
    'LIVE_EXISTING_DERIVATIVES_PENDING',
  );
  const queueState = async () => {
    const authorization =
      'Basic ' +
      Buffer.from('mio-dev-admin:' + dev.values.MIO_LOCAL_RABBITMQ_PASSWORD).toString('base64');
    const response = await fetch(
      'http://127.0.0.1:' + dev.values.MIO_LOCAL_RABBITMQ_MANAGEMENT_PORT + '/api/queues/mio-dev',
      { headers: { authorization }, redirect: 'error', signal: requestSignal(10000) },
    );
    assert.equal(response.status, 200, 'LIVE_BROKER_PREFLIGHT');
    return (await response.json()) as LiveQueue[];
  };
  assertLibraryTranscodeQueuesIdle(await queueState());
  env.DSH_HOME = resolve(directory, 'dsh');
  env.DSH_AGENTS_HOME = resolve(env.DSH_HOME, 'agents');
  runtime = await createPersistentDevProfileController(
    env,
    dev.origin,
    resolve(directory, 'profile.log'),
  );
  phase = 'upload-profile';
  await save();
  await startProfile();
  let owner = await authenticateOrCreateRetainedDevOwner(
    runtime.origin,
    retained?.login ?? { kind: 'apiKey', apiKey: 'unused' },
    'library-transcode',
  );
  await writeFile(
    resolve(directory, 'account.json'),
    JSON.stringify(
      { userId: owner.userId, email: owner.email, password: owner.password },
      null,
      2,
    ) + '\n',
    { mode: 0o600, flag: 'wx' },
  );
  if (retained) assert.equal(owner.userId, retained.ownerId, 'LIVE_RESUME_LOGIN_IDENTITY');
  report.ownerId = owner.userId;
  const call = (path: string, method = 'GET', value?: unknown, cookie = owner.cookie) =>
    fetch(runtime!.origin + path, {
      method,
      headers: {
        origin: browserOrigin,
        cookie,
        ...(value === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
      redirect: 'error',
      signal: requestSignal(30000),
    });
  const json = async <T>(response: Response, status = 200): Promise<T> => {
    assert.equal(response.status, status, 'LIVE_HTTP_STATUS');
    return (await response.json()) as T;
  };
  const history = () =>
    call('/api/v1/asset-history?mediaType=video&limit=100').then((response) =>
      json<{ items: HistoryItem[] }>(response),
    );
  let job: Job;
  let request: { requestId: string; assetId: string };
  let workerDirectory: string;
  if (retained) {
    phase = 'retained-result';
    job = retained.job;
    request = { requestId: job.requestId, assetId: retained.sourceAssetId };
    workerDirectory = resolve(retained.directory, 'worker');
    report.sourceAssetId = retained.sourceAssetId;
    report.requestId = job.requestId;
    report.jobId = job.jobId;
    report.job = job;
    report.sample = retained.sample;
    report.resumedExistingResult = true;
    await save();
  } else {
    phase = 'sample';
    await save();
    const sourcePath = resolve(directory, 'source.mp4');
    const made = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-nostdin',
        '-v',
        'error',
        '-n',
        '-f',
        'lavfi',
        '-i',
        large
          ? 'color=gray:size=480x270:rate=24:duration=125,noise=alls=100:allf=t+u:all_seed=20261127'
          : 'color=blue:size=160x90:rate=10:duration=1',
        '-an',
        '-c:v',
        'libx264',
        ...(large ? ['-preset', 'veryfast', '-crf', '34'] : []),
        '-threads',
        '2',
        '-pix_fmt',
        'yuv420p',
        sourcePath,
      ],
      { env: dev.host, encoding: 'utf8', timeout: large ? 60000 : 30000 },
    );
    assert.equal(made.status, 0, 'LIVE_SAMPLE_FAILED');
    const bytes = await readFile(sourcePath);
    assert(bytes.length > 0 && bytes.length <= (large ? 96 : 2) * 1024 * 1024, 'LIVE_SAMPLE_SIZE');
    report.sample = { bytes: bytes.length, sha256: digest(bytes) };
    phase = 'source-upload';
    await save();
    const ticket = await json<{
      assetId: string;
      uploadUrl: string;
      uploadHeaders?: Record<string, string>;
    }>(
      await call('/api/v1/assets/uploads', 'POST', {
        filename: 'library-transcode-source.mp4',
        contentType: 'video/mp4',
        size: bytes.length,
      }),
      201,
    );
    report.sourceAssetId = ticket.assetId;
    await save();
    const upload = await fetch(ticket.uploadUrl, {
      method: 'PUT',
      body: bytes,
      headers: { 'content-type': 'video/mp4', ...ticket.uploadHeaders },
      redirect: 'error',
      signal: requestSignal(30000),
    });
    assert.equal(upload.status, 200, 'LIVE_SOURCE_PUT');
    const source = await json<{
      status: string;
      derivatives?: { state?: string; status?: string };
    }>(await call('/api/v1/assets/' + ticket.assetId + '/complete', 'POST', {}));
    assert.equal(source.status, 'ready', 'LIVE_SOURCE_READY');
    assert.equal(source.derivatives?.status, 'disabled', 'LIVE_UPLOAD_COMPUTE_DISABLED');
    assert.equal((await history()).items.length, 0, 'LIVE_UPLOAD_NO_HISTORY');
    // Upload while compute is disabled; historical uploads are not automatically backfilled.
    await stopProfile();
    env.MIO_COMPUTE_ENABLED = 'true';
    phase = 'compute-profile';
    await save();
    assertLibraryTranscodeQueuesIdle(await queueState());
    const workerEnv = {
      ...localWorkerEnvironment('dev', dev.values, dev.host),
      MIO_COMPUTE_DIRECTORY: resolve(directory, 'worker'),
      MIO_COMPUTE_INSTANCE_ID: 'mio-library-' + runId,
    };
    workerDirectory = workerEnv.MIO_COMPUTE_DIRECTORY;
    const initialized = spawnSync(process.execPath, ['compute/dist/main.js', 'init'], {
      env: workerEnv,
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(initialized.status, 0, 'LIVE_WORKER_INIT');
    interrupt.signal.throwIfAborted();
    workerLog = await open(resolve(directory, 'worker.log'), 'wx', 0o600);
    interrupt.signal.throwIfAborted();
    worker = spawn(process.execPath, ['compute/dist/main.js', 'start'], {
      env: workerEnv,
      stdio: ['ignore', workerLog.fd, workerLog.fd],
    });
    let workerError = false;
    worker.on('error', () => {
      workerError = true;
    });
    const workerDeadline = epochMs() + 30000;
    let listening = false;
    while (epochMs() < workerDeadline) {
      assert(
        !workerError && worker.exitCode === null && worker.signalCode === null,
        'LIVE_WORKER_EXITED',
      );
      listening = (await queueState()).some(
        (queue) => queue.name === 'mio.compute.commands.v1' && queue.consumers === 1,
      );
      if (listening) break;
      await delay(250, undefined, { signal: interrupt.signal });
    }
    assert(listening, 'LIVE_WORKER_NOT_READY');
    await startProfile();
    owner = await authenticateOrCreateRetainedDevOwner(
      runtime.origin,
      { kind: 'login', email: owner.email, password: owner.password },
      'library-transcode',
    );
    request = { requestId: createId(), assetId: ticket.assetId };
    report.requestId = request.requestId;
    phase = 'transcode';
    await save();
    job = await json<Job>(await call('/api/v1/compute/jobs', 'POST', request), 202);
    report.jobId = job.jobId;
    await save();
    const deadline = epochMs() + 120000;
    while (!['succeeded', 'failed'].includes(job.status) && epochMs() < deadline) {
      assert(worker.exitCode === null && worker.signalCode === null, 'LIVE_WORKER_EXITED');
      await delay(500, undefined, { signal: interrupt.signal });
      job = await json<Job>(await call('/api/v1/compute/jobs/' + job.jobId));
    }
    report.job = job;
    await save();
  }
  assert.equal(job.status, 'succeeded', 'LIVE_TRANSCODE_NOT_SUCCEEDED');
  assert(job.resultAssetId, 'LIVE_RESULT_ASSET');
  const item = (await history()).items.find((entry) => entry.assetId === job.resultAssetId);
  assert(
    item && item.source.sourceName === '视频转码' && item.completedAt && item.original.downloadUrl,
    'LIVE_TRANSCODE_HISTORY',
  );
  const readOriginal = async (url: string) => {
    const response = await fetch(url, {
      redirect: 'error',
      signal: requestSignal(30000),
      ...(large ? { headers: { origin: browserOrigin } } : {}),
    });
    const allowOrigin = response.headers.get('access-control-allow-origin');
    if (large) {
      report.signedGet = { status: response.status, expectedOrigin: browserOrigin, allowOrigin };
      await save();
    }
    const failure =
      response.status !== 200
        ? 'LIVE_SIGNED_READ'
        : large && allowOrigin !== browserOrigin
          ? 'LIVE_SIGNED_GET_CORS'
          : undefined;
    if (failure) {
      await response.body?.cancel().catch(() => {});
      throw new Error(failure);
    }
    const reader = response.body!.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > outputLimit) {
        await reader.cancel();
        throw new Error('LIVE_OUTPUT_SIZE_LIMIT');
      }
      chunks.push(part.value);
    }
    const result = Buffer.concat(chunks);
    assert.equal(result.length, item.original.sizeBytes, 'LIVE_OUTPUT_SIZE');
    return result;
  };
  const result = await readOriginal(item.original.downloadUrl);
  const resultPath = resolve(directory, 'result.mp4');
  await writeFile(resultPath, result, { mode: 0o600, flag: 'wx' });
  const probed = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', resultPath],
    { env: dev.host, encoding: 'utf8', timeout: 10000 },
  );
  assert.equal(probed.status, 0, 'LIVE_OUTPUT_PROBE');
  const media = JSON.parse(probed.stdout) as {
    streams: { codec_type: string; codec_name: string; width?: number; height?: number }[];
    format: { duration: string };
  };
  assert(
    media.streams.some(
      (stream) =>
        stream.codec_type === 'video' &&
        stream.codec_name === 'h264' &&
        stream.width &&
        stream.height,
    ),
    'LIVE_OUTPUT_CODEC',
  );
  assert(
    Number(media.format.duration) >= (large ? 124.8 : 0.8) &&
      Number(media.format.duration) <= (large ? 125.5 : 1.5),
    'LIVE_OUTPUT_DURATION',
  );
  if (large)
    assert(
      result.length > MAX_PERSONAL_UPLOAD_BYTES,
      'LIVE_OUTPUT_MUST_EXCEED_PERSONAL_UPLOAD_LIMIT',
    );
  report.output = {
    bytes: result.length,
    sha256: digest(result),
    duration: Number(media.format.duration),
  };
  const anonymous = new URL(item.original.downloadUrl);
  anonymous.search = '';
  const denied = await fetch(anonymous, { redirect: 'error', signal: requestSignal(10000) });
  await denied.body?.cancel();
  report.anonymousStatus = denied.status;
  await save();
  assert.equal(denied.status, 403, 'LIVE_OUTPUT_MUST_BE_PRIVATE');
  let saved:
    | {
        folderId: string;
        files: FileView[];
        request: {
          requestId: string;
          folderId: string;
          sources: { kind: 'generation_history'; historyId: string }[];
        };
        response: { items: FileView[] };
        originalState: unknown;
      }
    | undefined;
  const originalState = async () =>
    (
      await pool!.query(
        'SELECT id,owner_id,filename,content_type,size_bytes,source_etag,raw_key,state,(SELECT count(*)::integer FROM mio_assets WHERE owner_id=$1) AS owner_assets FROM mio_assets WHERE owner_id=$1 AND id=$2',
        [owner.userId, job.resultAssetId],
      )
    ).rows;
  const checkPersonalHolds = async (files: FileView[]) => {
    const refs = await pool!.query<{ resource_id: string; asset_id: string; position_key: string }>(
      "SELECT resource_id,asset_id,position_key FROM mio_library_references WHERE owner_id=$1 AND consumer_kind='personal-library-item' ORDER BY resource_id",
      [owner.userId],
    );
    assert.deepEqual(
      refs.rows,
      files
        .map((file) => ({
          resource_id: file.libraryItemId,
          asset_id: job.resultAssetId,
          position_key: 'source',
        }))
        .sort((a, b) => a.resource_id.localeCompare(b.resource_id)),
      'LIVE_LARGE_INDEPENDENT_HOLDS',
    );
    const total = await pool!.query<{ total: number; active: number }>(
      'SELECT count(*)::integer AS total,count(*) FILTER (WHERE deleted_at IS NULL)::integer AS active FROM mio_personal_items WHERE owner_id=$1',
      [owner.userId],
    );
    assert.deepEqual(total.rows, [{ total: 3, active: 3 }], 'LIVE_LARGE_ALL_PERSONAL_ROWS');
  };
  if (large) {
    phase = 'large-generated-save';
    await save();
    const before = await originalState();
    assert.equal(before.length, 1, 'LIVE_ORIGINAL_REQUIRED');
    const personalReport: Record<string, unknown> = {
      folderRequestId: createId(),
      saveRequestId: createId(),
      secondSaveRequestId: createId(),
      copyRequestId: createId(),
    };
    report.personal = personalReport;
    await save();
    const folder = await json<{ folderId: string }>(
      await call('/api/v1/personal-library/folders', 'POST', {
        requestId: personalReport.folderRequestId,
        name: '大视频验证 ' + runId,
      }),
    );
    personalReport.folderId = folder.folderId;
    await save();
    const saveRequest = {
      requestId: personalReport.saveRequestId as string,
      folderId: folder.folderId,
      sources: [
        { kind: 'generation_history' as const, historyId: item.historyId },
        { kind: 'generation_history' as const, historyId: item.historyId },
      ],
    };
    const first = await json<{ items: FileView[] }>(
      await call('/api/v1/personal-library/saves', 'POST', saveRequest),
    );
    assert.equal(first.items.length, 1, 'LIVE_LARGE_SAVE_DEDUPLICATED');
    personalReport.firstItemId = first.items[0]!.libraryItemId;
    await save();
    assert.deepEqual(
      await json(await call('/api/v1/personal-library/saves', 'POST', saveRequest)),
      first,
      'LIVE_LARGE_SAVE_REPLAY',
    );
    const second = await json<{ items: FileView[] }>(
      await call('/api/v1/personal-library/saves', 'POST', {
        ...saveRequest,
        requestId: personalReport.secondSaveRequestId,
      }),
    );
    assert.equal(second.items.length, 1, 'LIVE_LARGE_SECOND_SAVE_COUNT');
    personalReport.secondItemId = second.items[0]!.libraryItemId;
    await save();
    const expectedName = '大视频独立副本-' + runId;
    const renamed = await json<FileView>(
      await call('/api/v1/personal-library/items/' + first.items[0]!.libraryItemId, 'PATCH', {
        baseRevision: first.items[0]!.revision,
        name: expectedName,
      }),
    );
    assert.equal(renamed.name, expectedName, 'LIVE_LARGE_RENAMED_NAME');
    assert.equal(renamed.libraryItemId, first.items[0]!.libraryItemId, 'LIVE_LARGE_RENAMED_ID');
    assert.equal(
      BigInt(renamed.revision),
      BigInt(first.items[0]!.revision) + 1n,
      'LIVE_LARGE_RENAMED_REVISION',
    );
    personalReport.renamed = renamed;
    await save();
    const copyRequest = {
      requestId: personalReport.copyRequestId,
      targetFolderId: folder.folderId,
      items: [{ kind: 'file', libraryItemId: renamed.libraryItemId, revision: renamed.revision }],
    };
    const copied = await json<{ items: FileView[] }>(
      await call('/api/v1/personal-library/copies', 'POST', copyRequest),
    );
    assert.equal(copied.items.length, 1, 'LIVE_LARGE_COPY_COUNT');
    personalReport.copiedItemId = copied.items[0]!.libraryItemId;
    await save();
    assert.deepEqual(
      await json(await call('/api/v1/personal-library/copies', 'POST', copyRequest)),
      copied,
      'LIVE_LARGE_COPY_REPLAY',
    );
    const files = [renamed, second.items[0]!, copied.items[0]!];
    assert.equal(
      new Set(files.map((file) => file.libraryItemId)).size,
      3,
      'LIVE_LARGE_LOGICAL_IDENTITIES',
    );
    assert(
      files.every(
        (file) =>
          file.assetId === job.resultAssetId &&
          file.size === result.length &&
          file.folderId === folder.folderId,
      ),
      'LIVE_LARGE_SHARED_ORIGINAL',
    );
    const found = await json<{ items: FileView[] }>(
      await call('/api/v1/personal-library/search?q=' + encodeURIComponent(expectedName)),
    );
    assert.deepEqual(
      found.items.map((file) => file.libraryItemId).sort(),
      [renamed.libraryItemId, copied.items[0]!.libraryItemId].sort(),
      'LIVE_LARGE_CHINESE_SEARCH',
    );
    assert.deepEqual(
      await json(await call('/api/v1/personal-library/saves', 'POST', saveRequest)),
      first,
      'LIVE_LARGE_RENAMED_SAVE_REPLAY',
    );
    const replayNodes = await json<{ items: FileView[] }>(
      await call('/api/v1/personal-library/nodes?folderId=' + folder.folderId),
    );
    assert.deepEqual(
      replayNodes.items.sort((a, b) => a.libraryItemId.localeCompare(b.libraryItemId)),
      [...files].sort((a, b) => a.libraryItemId.localeCompare(b.libraryItemId)),
      'LIVE_LARGE_REPLAY_PRESERVES_METADATA',
    );
    await checkPersonalHolds(files);
    assert.deepEqual(await originalState(), before, 'LIVE_LARGE_ASSET_ROWS_AND_ORIGINAL_UNCHANGED');
    assert.deepEqual(
      (await history()).items.map((entry) => entry.historyId),
      [item.historyId],
      'LIVE_LARGE_NO_NEW_HISTORY',
    );
    saved = {
      folderId: folder.folderId,
      files,
      request: saveRequest,
      response: first,
      originalState: before,
    };
    report.personal = {
      ...personalReport,
      folderId: folder.folderId,
      itemIds: files.map((file) => file.libraryItemId),
      assetId: job.resultAssetId,
      bytes: result.length,
      holds: 3,
      logicalCopies: 3,
      saveRequestId: saveRequest.requestId,
      copyRequestId: copyRequest.requestId,
    };
    await save();
  }
  phase = 'process-restart';
  await save();
  await stopProfile();
  await stopWorker();
  if (worker) assert.equal(worker.exitCode, 0, 'LIVE_WORKER_SHUTDOWN');
  await startProfile();
  owner = await authenticateOrCreateRetainedDevOwner(
    runtime.origin,
    { kind: 'login', email: owner.email, password: owner.password },
    'library-transcode',
  );
  assert.equal(owner.userId, report.ownerId, 'LIVE_RELOGIN_IDENTITY');
  if (retained) await checkRetainedJob();
  else {
    assert.deepEqual(
      await json<Job>(await call('/api/v1/compute/jobs/' + job.jobId)),
      job,
      'LIVE_RESTART_JOB',
    );
    assert.deepEqual(
      await json<Job>(await call('/api/v1/compute/jobs', 'POST', request)),
      job,
      'LIVE_REQUEST_REPLAY',
    );
  }
  const again = (await history()).items.find((entry) => entry.assetId === job.resultAssetId);
  assert(
    again &&
      again.historyId === item.historyId &&
      again.revision === item.revision &&
      again.completedAt === item.completedAt,
    'LIVE_RESTART_HISTORY',
  );
  const resolved = await json<{ items: { available: boolean; downloadUrl?: string }[] }>(
    await call('/api/v1/assets/resolve', 'POST', { assetIds: [job.resultAssetId] }),
  );
  assert(resolved.items[0]?.available && resolved.items[0].downloadUrl, 'LIVE_RESTART_RESOLVE');
  assert.equal(
    digest(await readOriginal(resolved.items[0].downloadUrl)),
    digest(result),
    'LIVE_RESTART_SHA256',
  );
  if (saved) {
    assert.deepEqual(
      await json(await call('/api/v1/personal-library/saves', 'POST', saved.request)),
      saved.response,
      'LIVE_LARGE_RESTART_SAVE_REPLAY',
    );
    const nodes = await json<{ items: FileView[] }>(
      await call('/api/v1/personal-library/nodes?folderId=' + saved.folderId),
    );
    assert.deepEqual(
      nodes.items.sort((a, b) => a.libraryItemId.localeCompare(b.libraryItemId)),
      [...saved.files].sort((a, b) => a.libraryItemId.localeCompare(b.libraryItemId)),
      'LIVE_LARGE_RESTART_METADATA',
    );
    await checkPersonalHolds(saved.files);
    assert.deepEqual(await originalState(), saved.originalState, 'LIVE_LARGE_RESTART_ORIGINAL');
  }
  const other = await authenticateOrCreateRetainedDevOwner(
    runtime.origin,
    { kind: 'apiKey', apiKey: 'unused' },
    'library-transcode-other',
  );
  if (!retained) {
    // Retained-only verification deliberately leaves the compute API disabled.
    assert.equal(
      (await call('/api/v1/compute/jobs/' + job.jobId, 'GET', undefined, other.cookie)).status,
      404,
      'LIVE_OTHER_JOB_DENIED',
    );
  }
  const otherResolved = await json<{ items: { available: boolean }[] }>(
    await call('/api/v1/assets/resolve', 'POST', { assetIds: [job.resultAssetId] }, other.cookie),
  );
  assert.deepEqual(
    otherResolved.items,
    [{ assetId: job.resultAssetId, available: false }],
    'LIVE_OTHER_ASSET_DENIED',
  );
  if (saved) {
    const deniedSave = await call(
      '/api/v1/personal-library/saves',
      'POST',
      { ...saved.request, requestId: createId(), folderId: null },
      other.cookie,
    );
    assert.equal(deniedSave.status, 404, 'LIVE_LARGE_OTHER_SAVE_DENIED');
    const body = (await deniedSave.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, 'SOURCE_NOT_FOUND', 'LIVE_LARGE_OTHER_SAVE_ERROR');
  }
  const otherHistory = await json<{ items: HistoryItem[] }>(
    await call('/api/v1/asset-history?mediaType=video&limit=100', 'GET', undefined, other.cookie),
  );
  assert(
    !otherHistory.items.some(
      (entry) => entry.historyId === item.historyId || entry.assetId === job.resultAssetId,
    ),
    'LIVE_OTHER_HISTORY_DENIED',
  );
  const counts = (
    await pool.query<{ outputs: number; history: number; outbox: number; holds: number }>(
      "SELECT (SELECT count(*)::integer FROM mio_library_outputs WHERE business_task_id=$1 AND source_kind='transcode') AS outputs,(SELECT count(*)::integer FROM mio_library_history WHERE asset_id=$2) AS history,(SELECT count(*)::integer FROM mio_compute_outbox WHERE job_id=$1) AS outbox,(SELECT count(*)::integer FROM mio_library_references WHERE consumer_kind='compute-task' AND resource_id=$1::text) AS holds",
      [job.jobId, job.resultAssetId],
    )
  ).rows[0]!;
  assert.deepEqual(
    counts,
    { outputs: 1, history: 1, outbox: 1, holds: 0 },
    'LIVE_NO_DUPLICATES_OR_ACTIVE_HOLDS',
  );
  const journal = new DatabaseSync(resolve(workerDirectory, 'journal.sqlite3'), {
    readOnly: true,
  });
  try {
    const frozen = (
      await pool.query<{
        command: unknown;
        input_asset_id: string;
        input_key: string;
        input_size: string;
        input_etag: string;
        attempt_id: string;
        command_id: string;
      }>(
        "SELECT o.command,j.input_asset_id,j.input_key,j.input_size,j.input_etag,j.attempt_id,j.command_id FROM mio_compute_jobs j JOIN mio_compute_outbox o ON o.job_id=j.id WHERE j.id=$1 AND j.owner_id=$2 AND j.state='succeeded' AND j.attempt=$3 AND j.result_asset_id=$4",
        [job.jobId, owner.userId, job.attempt, job.resultAssetId],
      )
    ).rows;
    assert.equal(frozen.length, 1, 'LIVE_ADMITTED_COMMAND_REQUIRED');
    const admitted = frozen[0]!;
    assertLibraryTranscodeLiveAttempt(
      journal
        .prepare(
          'SELECT attempt_id,command_id,command_json,phase,output_size,output_sha256 FROM attempts',
        )
        .all(),
      admitted.command,
      {
        jobId: job.jobId,
        attempt: job.attempt,
        attemptId: admitted.attempt_id,
        commandId: admitted.command_id,
        input: {
          assetId: admitted.input_asset_id,
          key: admitted.input_key,
          sizeBytes: Number(admitted.input_size),
          etag: admitted.input_etag,
        },
        outputSize: result.length,
        outputSha256: digest(result),
      },
    );
    report.workerAttempts = 1;
    report.workerIdentityAndOutputMatched = true;
  } finally {
    journal.close();
  }
  report.counts = counts;
  report.historyId = item.historyId;
  report.checks = {
    realFfmpeg: true,
    uploadNoHistory: true,
    sourceSnapshot: true,
    privateOriginal: true,
    processRestart: true,
    relogin: true,
    ...(retained ? { resumedExistingResult: true } : { requestReplay: true }),
    stableHistory: true,
    originalDigestAfterRestart: true,
    crossOwnerDenied: true,
    ...(large
      ? {
          abovePersonalUploadLimit: true,
          independentPersonalCopies: true,
          personalMetadataAfterRestart: true,
          personalHoldsAfterRestart: true,
          noNewAssetOrHistoryOnSave: true,
          signedGetCors: true,
        }
      : {}),
  };
  report.ok = true;
  phase = 'complete';
} catch (error) {
  const message = error instanceof Error ? error.message.split('\n')[0] : '';
  const code =
    message && /^[A-Z0-9_]+$/.test(message)
      ? message
      : error instanceof Error && 'code' in error
        ? String(error.code)
        : '';
  report.errorCode = /^[A-Z0-9_]+$/.test(code) ? code : 'LIVE_UNEXPECTED_FAILURE';
  process.exitCode = 1;
} finally {
  let cleanupFailed = false;
  for (const close of [
    stopProfile,
    () => runtime?.close(),
    stopWorker,
    () => workerLog?.close(),
    () => pool?.end(),
    () => interrupt.close(),
  ]) {
    try {
      await close();
    } catch {
      cleanupFailed = true;
    }
  }
  report.resourcesClosed = !cleanupFailed;
  if (interrupt.signalName) {
    report.signal = interrupt.signalName;
    report.ok = false;
    report.errorCode = 'LIVE_INTERRUPTED';
    process.exitCode = 1;
  }
  if (cleanupFailed) {
    report.ok = false;
    process.exitCode = 1;
  }
  report.finishedAt = utcISOString();
  await save();
  console.log(
    JSON.stringify({ ok: report.ok, phase, errorCode: report.errorCode, report: reportPath }),
  );
}
