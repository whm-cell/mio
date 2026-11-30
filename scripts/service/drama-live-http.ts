import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';

const HTTP_LIMIT = 20_000;
const TASK_INTERVAL = 2_000;
const ASSET_LIMIT = 32 * 1024 ** 2;
const RUNNING = new Set([
  'accepted',
  'queued',
  'pending',
  'running',
  'submitted',
  'processing',
  'materializing',
  'reconciling',
  'cancel_requested',
]);

export interface ProbeTask {
  id: string;
  state: string;
  errorCode?: string | null;
  settledRevision?: number;
  output?: unknown;
}

export function probeCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/^[A-Z][A-Z0-9_]{2,96}$/.test(message)) return message;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{4,96}$/.test(code) ? code : 'DRAMA_PROBE_ERROR';
}

export function evidence(directory: string) {
  return (event: string, fields: object = {}) =>
    appendFileSync(
      join(directory, 'observations.jsonl'),
      `${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`,
      { mode: 0o600 },
    );
}
export type Evidence = ReturnType<typeof evidence>;

export function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function responseCode(value: unknown): string | undefined {
  const code = (value as { error?: { code?: unknown } } | null)?.error?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,96}$/.test(code) ? code : undefined;
}

function cosUrl(raw: string): URL {
  const url = new URL(raw);
  assert(
    url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      /\.cos(?:-internal)?\.[\da-z-]+\.myqcloud\.com$/.test(url.hostname),
    'DRAMA_PROBE_COS_URL_INVALID',
  );
  return url;
}

export async function readLoginFile(filename: string) {
  const info = await lstat(filename);
  assert(info.isFile() && (info.mode & 0o077) === 0 && info.size <= 8192, 'DRAMA_PROBE_LOGIN_FILE');
  const { email, password } = JSON.parse(await readFile(filename, 'utf8')) as {
    email?: unknown;
    password?: unknown;
  };
  assert(typeof email === 'string' && typeof password === 'string', 'DRAMA_PROBE_LOGIN_FILE');
  return { email, password };
}

export async function login(
  origin: string,
  { email, password }: Awaited<ReturnType<typeof readLoginFile>>,
  record: Evidence,
) {
  const response = await fetch(`${origin}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
    redirect: 'error',
    signal: AbortSignal.timeout(HTTP_LIMIT),
  });
  record('sign-in', { status: response.status });
  const cookie = response.headers
    .getSetCookie()
    .map((item) => item.split(';')[0])
    .join('; ');
  await response.body?.cancel();
  assert(response.ok && cookie, 'DRAMA_PROBE_SIGN_IN_FAILED');
  const api = createHttp(origin, cookie, record);
  const identity = await api<{ userId: string }>('identity', '/me');
  assert(typeof identity.userId === 'string' && identity.userId.length > 0, 'DRAMA_PROBE_IDENTITY');
  return { api, ownerId: identity.userId };
}

function createHttp(origin: string, cookie: string, record: Evidence) {
  return async function api<T>(
    step: string,
    path: string,
    body?: object,
    method = body === undefined ? 'GET' : 'POST',
    expected: number | readonly number[] = 200,
  ): Promise<T> {
    const requestId = (body as { requestId?: string } | undefined)?.requestId;
    let response: Response;
    try {
      response = await fetch(`${origin}/api/v1${path}`, {
        method,
        headers: { origin, cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(HTTP_LIMIT),
      });
    } catch {
      record('http-response-unknown', { step, method, requestId });
      throw new Error('DRAMA_PROBE_HTTP_UNKNOWN');
    }
    const value: unknown = response.status === 204 ? null : await response.json().catch(() => null);
    const code = responseCode(value);
    record('http', { step, method, requestId, status: response.status, code });
    if (response.ok && response.status !== 204 && value === null)
      throw new Error('DRAMA_PROBE_HTTP_UNKNOWN');
    const accepted =
      typeof expected === 'number'
        ? response.status === expected
        : expected.includes(response.status);
    assert(accepted, code ?? 'DRAMA_PROBE_HTTP_STATUS');
    return value as T;
  };
}
export type ProbeHttp = ReturnType<typeof createHttp>;

export async function waitForState<T extends { state: string; errorCode?: string | null }>(
  read: () => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const result = await read();
      if (!RUNNING.has(result.state)) return result;
    } catch (error) {
      if (probeCode(error) !== 'DRAMA_PROBE_HTTP_UNKNOWN') throw error;
    }
    await delay(TASK_INTERVAL);
  }
  throw new Error('DRAMA_PROBE_TASK_WAIT_EXPIRED');
}

interface TaskApi {
  api: ProbeHttp;
  directory: string;
  record: Evidence;
  pool: Pool;
  providers: Pool;
  projectId: string;
  ownerId: string;
}

export type SupplierExpectation = {
  operation: 'chat' | 'image.generate' | 'audio.tts' | 'video.generate';
  modelId: string;
  marker: string;
};

async function originalTaskId(context: TaskApi, requestId: string) {
  const { pool, ownerId, projectId } = context;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const found = await pool.query<{ id: string }>(
      'SELECT id FROM mio_drama_tasks WHERE owner_id=$1 AND project_id=$2 AND request_id=$3',
      [ownerId, projectId, requestId],
    );
    if (found.rows.length === 1) return found.rows[0]!.id;
    await delay(TASK_INTERVAL);
  }
  throw new Error('DRAMA_PROBE_ADMISSION_UNCONFIRMED');
}

export async function runDramaTask(
  context: TaskApi,
  step: string,
  path: string,
  body: object,
  timeoutMs: number,
  supplier: SupplierExpectation | false,
): Promise<ProbeTask> {
  const { api, directory, providers, projectId, record } = context;
  const requestId = randomUUID();
  const intent = join(directory, 'supplier-intent.json');
  record('task-request', { step, requestId, supplierPostLimit: supplier ? 1 : 0 });
  if (supplier) {
    const { rows } = await providers.query<{ submit_path: string }>(
      `SELECT submit_path FROM mio_provider_model_routes
       WHERE provider_type='onelink' AND raw_model_id=$1 AND operation=$2 AND enabled`,
      [supplier.modelId, supplier.operation],
    );
    const submitPath = rows[0]?.submit_path;
    assert(
      submitPath && /^\/[A-Za-z0-9._/-]+$/.test(submitPath),
      'DRAMA_PROBE_SUPPLIER_ROUTE_UNCONFIRMED',
    );
    writeFileSync(
      intent,
      JSON.stringify({
        requestId,
        operation: supplier.operation,
        path: submitPath,
        marker: supplier.marker,
        expiresAt: Date.now() + timeoutMs,
      }),
      {
        mode: 0o600,
        flag: 'wx',
      },
    );
    record('supplier-intent', {
      step,
      requestId,
      operation: supplier.operation,
      modelId: supplier.modelId,
    });
  }
  try {
    let taskId: string;
    try {
      taskId = (await api<ProbeTask>(step, path, { requestId, ...body }, 'POST', 202)).id;
    } catch (error) {
      if (probeCode(error) !== 'DRAMA_PROBE_HTTP_UNKNOWN') throw error;
      taskId = await originalTaskId(context, requestId);
      record('original-task-identified', { step, requestId, taskId });
    }
    const statusPath = `/drama-projects/${projectId}/tasks/${taskId}`;
    record('task-admitted', { step, requestId, taskId });
    const task = await waitForState(() => api<ProbeTask>(step, statusPath), timeoutMs);
    record('task-terminal', { step, requestId, taskId, state: task.state, code: task.errorCode });
    assert(task.state === 'succeeded', task.errorCode ?? 'DRAMA_PROBE_TASK_NOT_SUCCESSFUL');
    return task;
  } finally {
    if (supplier) {
      rmSync(intent, { force: true });
      const dispatched = existsSync(join(directory, `${requestId}.supplier-post.json`));
      record('supplier-budget', { step, requestId, dispatchCount: dispatched ? 1 : 0 });
    }
  }
}

export async function downloadAsset(
  api: ProbeHttp,
  projectId: string,
  assetId: string,
  record: Evidence,
  step: string,
): Promise<Buffer> {
  const { assets } = await api<{ assets: { downloadUrl?: string; size?: number }[] }>(
    step,
    '/assets/resolve',
    { dramaProjectId: projectId, assetIds: [assetId] },
  );
  const asset = assets[0];
  assert(
    asset?.downloadUrl && asset.size && asset.size <= ASSET_LIMIT,
    'DRAMA_PROBE_ASSET_UNAVAILABLE',
  );
  const response = await fetch(cosUrl(asset.downloadUrl), {
    redirect: 'error',
    signal: AbortSignal.timeout(HTTP_LIMIT),
  });
  assert(response.ok, 'DRAMA_PROBE_COS_DOWNLOAD');
  const bytes = Buffer.from(await response.arrayBuffer());
  assert(bytes.byteLength === asset.size, 'DRAMA_PROBE_COS_SIZE');
  record('asset-download', { step, assetId, size: bytes.byteLength, sha256: digest(bytes) });
  return bytes;
}

export async function uploadVideo(api: ProbeHttp, bytes: Buffer, record: Evidence) {
  const suffix = randomUUID().slice(0, 8);
  const asset = await api<{
    assetId: string;
    uploadUrl: string;
    uploadHeaders?: Record<string, string>;
  }>(
    'upload-fixture-video',
    '/assets/uploads',
    { filename: `drama-probe-${suffix}.mp4`, contentType: 'video/mp4', size: bytes.byteLength },
    'POST',
    201,
  );
  const response = await fetch(cosUrl(asset.uploadUrl), {
    method: 'PUT',
    body: new Uint8Array(bytes),
    headers: {
      'content-type': 'video/mp4',
      'content-length': String(bytes.byteLength),
      ...asset.uploadHeaders,
    },
    redirect: 'error',
    signal: AbortSignal.timeout(HTTP_LIMIT),
  });
  record('cos-upload', {
    status: response.status,
    assetId: asset.assetId,
    size: bytes.byteLength,
    sha256: digest(bytes),
    source: 'ffmpeg-testsrc2-sine',
  });
  await response.body?.cancel();
  assert(response.ok, 'DRAMA_PROBE_COS_UPLOAD');
  await api('complete-fixture-video', `/assets/${asset.assetId}/complete`, {});
  return asset.assetId;
}
