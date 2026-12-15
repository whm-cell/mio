import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import sharp from 'sharp';
import type { ComputeCommandV1, ComputeResultV1 } from '@mio/compute-contracts';
import { Journal } from '../../compute/src/adapters/journal.ts';
import { ObjectStore } from '../../compute/src/adapters/cos.ts';
import { Worker } from '../../compute/src/worker.ts';
import { createAssetLibraryHandler } from '../../src/asset-library/http.ts';
import { createAssetLibraryService } from '../../src/asset-library/service.ts';
import { AssetLibraryStore } from '../../src/asset-library/store.ts';
import { readAssetConfig } from '../../src/assets/config.ts';
import { DIRECT_UPLOAD_HEADERS } from '../../src/assets/contracts.ts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { readAuthConfig } from '../../src/auth/config.ts';
import { createAuthHandler } from '../../src/auth/http.ts';
import { createAuthentication } from '../../src/auth/service.ts';
import { lockComputeCapacity } from '../../src/compute/capacity.ts';
import { computeTransaction } from '../../src/compute/database.ts';
import { createComputeHandler } from '../../src/compute/transcode/http.ts';
import { createComputeService } from '../../src/compute/transcode/service.ts';
import { ComputeStore } from '../../src/compute/transcode/store.ts';
import { createCosStorage } from '../../src/integrations/cos.ts';
import { ComputeBroker } from '../../src/integrations/rabbitmq.ts';
import type { Folder, LibraryItem } from '../../src/personal-library/contracts.ts';
import { createPersonalLibraryHandler } from '../../src/personal-library/http.ts';
import { createPersonalUploads } from '../../src/personal-library/uploads.ts';
import { PersonalUploadStore } from '../../src/personal-library/upload-store.ts';
import {
  authenticateOrCreateRetainedDevOwner,
  parseLiveAuthInput,
  preparePersistentDevEnvironment,
} from '../support/local-dev-live.ts';
import { writeVideoProbeFixture } from '../support/video-probe-fixtures.ts';

// Standalone only: the gate precedes Git/task reads, .env loading, migrations and every request.
if (process.env.MIO_RUN_LIVE_PERSONAL_LIBRARY !== 'yes')
  throw new Error('PERSONAL_LIBRARY_LIVE_OPT_IN_REQUIRED');

const TASK = 'unified-asset-library-u1-018c6514c9a91132';
const MAX_BYTES = 20_971_520;
const runId = randomUUID();
const evidenceDirectory = resolve(
  '.work/tasks',
  TASK,
  'evidence',
  `personal-library-live-${runId}`,
);
const runtimeDirectory = resolve('.runtime/dev/personal-library-live', runId);
const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

type Upload = {
  assetId: string;
  uploadUrl: string;
  expiresIn: number;
  uploadHeaders?: Record<string, string>;
};
type Completed = { status: 'completed'; item: LibraryItem };
type Cancelled = { status: 'cancelled'; assetId: string };
type Sample = {
  filename: string;
  contentType: 'image/jpeg' | 'image/png' | 'video/mp4' | 'audio/mpeg';
  bytes: Buffer;
};
type Resolved = {
  assetId: string;
  available: boolean;
  contentType: string;
  size: number;
  originalUrl: string;
  downloadUrl: string;
  expiresIn: number;
};
type ReadObservation = {
  method: 'readImage' | 'readPrefix' | 'readMedia' | 'readAudio' | 'copy';
  assetId: string;
  size?: number;
  limit?: number;
};
type HeadObservation = {
  assetId: string;
  key: string;
};
type HttpCall = <T>(path: string, body?: unknown, expected?: number, method?: string) => Promise<T>;

// Run independent upload/compute checks before the final strict inline-preview gate.
// Signed URLs stay in memory only, never in retained evidence.
const inlineChecks: { asset: Resolved; size: number; digest: string }[] = [];

const report = {
  runId,
  candidate: null as { commit: string; contractRevision: number } | null,
  environment: 'mio_dev',
  status: 'running',
  failureCode: null as string | null,
  phase: 'candidate',
  retained: true,
  transport: 'real HTTP, PostgreSQL and private COS; compute delivery is in-process, not RabbitMQ',
  limits: { directPuts: 11, computeCommands: 1, generationPosts: 0 },
  directPuts: 0,
  observations: [] as Record<string, unknown>[],
  reads: [] as ReadObservation[],
  heads: [] as HeadObservation[],
  notCovered: [
    'external frontend/browser CORS and queue refresh behavior',
    'RabbitMQ transport, official DSH profile loading and provider image generation',
    'Seedance import, recycle expiry/GC and asynchronous derivative execution',
    'a 1-byte request is admitted then cancelled; it is not valid media and is not completed',
  ],
};
let evidenceReady = false;
let evidenceWrite = Promise.resolve();
// Concurrent cancel/complete observations must not truncate or interleave the same evidence file.
const save = () => {
  const contents = JSON.stringify(report, null, 2) + '\n';
  evidenceWrite = evidenceWrite.then(() =>
    writeFile(resolve(evidenceDirectory, 'report.json'), contents, { mode: 0o600 }),
  );
  return evidenceWrite;
};
const record = async (observation: Record<string, unknown>) => {
  report.observations.push(observation);
  await save();
};

/** Generated fixtures only; a valid ISO BMFF free box makes the boundary MP4 exactly 20 MiB. */
async function samples(): Promise<Sample[]> {
  const inputs = resolve(runtimeDirectory, 'inputs');
  await mkdir(inputs, { recursive: true, mode: 0o700 });
  const image = sharp({
    create: { width: 32, height: 24, channels: 3, background: '#3970a0' },
  });
  const jpeg = await image.clone().jpeg().toBuffer();
  const png = await image.clone().png().toBuffer();
  image.destroy();
  const videoPath = writeVideoProbeFixture(inputs, 'mp4');
  const audioPath = resolve(inputs, 'tone.mp3');
  execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-n',
      '-i',
      videoPath,
      '-vn',
      '-c:a',
      'libmp3lame',
      '-threads',
      '1',
      '-q:a',
      '9',
      audioPath,
    ],
    { timeout: 30_000, stdio: 'ignore' },
  );
  const video = await readFile(videoPath);
  const audio = await readFile(audioPath);
  const padding = Buffer.alloc(MAX_BYTES - video.length);
  assert(padding.length >= 8, 'PERSONAL_LIBRARY_LIVE_BOUNDARY_FIXTURE');
  padding.writeUInt32BE(padding.length, 0);
  padding.write('free', 4, 'ascii');
  const boundary = Buffer.concat([video, padding]);
  await writeFile(resolve(inputs, 'boundary.mp4'), boundary, { mode: 0o600, flag: 'wx' });
  for (const [path, mediaType] of [
    [videoPath, 'video'],
    [audioPath, 'audio'],
    [resolve(inputs, 'boundary.mp4'), 'video'],
  ] as const) {
    const probe = JSON.parse(
      execFileSync(
        'ffprobe',
        ['-v', 'error', '-show_entries', 'stream=codec_type:format=duration', '-of', 'json', path],
        { encoding: 'utf8', timeout: 10_000 },
      ),
    ) as {
      streams: { codec_type: string }[];
      format: { duration: string };
    };
    assert(probe.streams.some((stream) => stream.codec_type === mediaType));
    assert(Number(probe.format.duration) > 0, 'PERSONAL_LIBRARY_LIVE_REAL_MEDIA_REQUIRED');
  }
  return [
    { filename: '实证.jpg', contentType: 'image/jpeg', bytes: jpeg },
    { filename: '实证.jpeg', contentType: 'image/jpeg', bytes: jpeg },
    { filename: '实证.png', contentType: 'image/png', bytes: png },
    { filename: '实证.mp4', contentType: 'video/mp4', bytes: video },
    { filename: '实证.mp3', contentType: 'audio/mpeg', bytes: audio },
    { filename: '边界20MiB.mp4', contentType: 'video/mp4', bytes: boundary },
  ];
}

/** The observer records single-HEAD confirmations and the post-commit image read. No other content reads or copies. */
function observeReads(objects: AssetObjectStore): AssetObjectStore {
  const assetIdFromKey = (key: string) => key.split('/')[2] ?? key.split('/').at(-1)!;
  const forbiddenRead =
    (method: Exclude<ReadObservation['method'], 'copy'>) =>
    async (key: string, _etag: string, size: number) => {
      report.reads.push({ method, assetId: assetIdFromKey(key), size });
      await save();
      throw new Error('PERSONAL_LIBRARY_LIVE_CONTENT_READ_FORBIDDEN');
    };
  return {
    ...objects,
    async head(key, signal) {
      report.heads.push({ assetId: assetIdFromKey(key), key });
      await save();
      return objects.head(key, signal);
    },
    async copy(source, target, etag, signal) {
      report.reads.push({ method: 'copy', assetId: assetIdFromKey(source) });
      await save();
      void target;
      void etag;
      void signal;
      throw new Error('PERSONAL_LIBRARY_LIVE_COPY_FORBIDDEN');
    },
    async readImage(key, etag, size, signal) {
      report.reads.push({ method: 'readImage', assetId: assetIdFromKey(key), size });
      await save();
      return objects.readImage!(key, etag, size, signal);
    },
    readMedia: forbiddenRead('readMedia'),
    readAudio: forbiddenRead('readAudio'),
    async readPrefix(key, _etag, size, maxBytes) {
      report.reads.push({
        method: 'readPrefix',
        assetId: assetIdFromKey(key),
        size,
        limit: maxBytes,
      });
      await save();
      throw new Error('PERSONAL_LIBRARY_LIVE_CONTENT_READ_FORBIDDEN');
    },
  };
}

async function put(upload: Upload, sample: Sample) {
  assert(report.directPuts < report.limits.directPuts, 'PERSONAL_LIBRARY_LIVE_PUT_BUDGET');
  report.directPuts++;
  await record({
    action: 'direct-put-dispatch',
    assetId: upload.assetId,
    size: sample.bytes.length,
    sha256: sha256(sample.bytes),
  });
  const response = await fetch(upload.uploadUrl, {
    method: 'PUT',
    ...(upload.uploadHeaders ? { headers: upload.uploadHeaders } : {}),
    body: sample.bytes as Uint8Array<ArrayBuffer>,
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
  });
  await record({ action: 'direct-put', assetId: upload.assetId, status: response.status });
  assert.equal(response.status, 200, 'PERSONAL_LIBRARY_LIVE_PUT_FAILED');
  await response.arrayBuffer();
}

/** Reads are client-side signed COS GETs, streamed into a digest, never through the app. */
async function download(
  url: string,
  assetId: string,
  expectedSize: number,
  expectedSha256: string,
  disposition: 'inline' | 'attachment',
) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
  await record({
    action: `direct-${disposition}`,
    assetId,
    status: response.status,
    contentDisposition: response.headers.get('content-disposition'),
    forceDownload: response.headers.get('x-cos-force-download'),
  });
  assert.equal(response.status, 200, 'PERSONAL_LIBRARY_LIVE_DOWNLOAD_FAILED');
  assert(
    response.headers.get('content-disposition')?.startsWith(disposition),
    disposition === 'inline'
      ? 'PERSONAL_LIBRARY_LIVE_INLINE_PREVIEW_BLOCKED'
      : 'PERSONAL_LIBRARY_LIVE_ATTACHMENT_REQUIRED',
  );
  assert(response.body, 'PERSONAL_LIBRARY_LIVE_DOWNLOAD_BODY');
  const hash = createHash('sha256');
  let size = 0;
  for await (const bytes of response.body) {
    size += bytes.length;
    assert(size <= expectedSize, 'PERSONAL_LIBRARY_LIVE_DOWNLOAD_SIZE');
    hash.update(bytes);
  }
  assert.equal(size, expectedSize, 'PERSONAL_LIBRARY_LIVE_DOWNLOAD_SIZE');
  const digest = hash.digest('hex');
  assert.equal(digest, expectedSha256, 'PERSONAL_LIBRARY_LIVE_DOWNLOAD_HASH');
  await record({ action: 'download-verified', assetId, size, sha256: digest, disposition });
}

async function positiveUploads(
  call: HttpCall,
  pool: Pool,
  ownerId: string,
  folder: Folder,
  files: Sample[],
) {
  const created = await call<{ items: Upload[] }>(
    '/personal-library/uploads',
    {
      targetFolderId: folder.folderId,
      files: files.map((file) => ({
        filename: file.filename,
        contentType: file.contentType,
        size: file.bytes.length,
      })),
    },
    201,
  );
  assert.equal(created.items.length, files.length);
  const completed: Completed[] = [];
  for (const [index, upload] of created.items.entries()) {
    const file = files[index]!;
    assert.equal(upload.expiresIn, 300);
    assert.deepEqual(upload.uploadHeaders, DIRECT_UPLOAD_HEADERS);
    const uploadKey = decodeURIComponent(new URL(upload.uploadUrl).pathname.slice(1));
    assert(
      uploadKey.startsWith(`mio/raw/${upload.assetId}/`),
      'PERSONAL_LIBRARY_LIVE_DIRECT_RAW_KEY',
    );
    await put(upload, file);
    const result = await call<Completed>(
      `/personal-library/uploads/${upload.assetId}/complete`,
      {},
    );
    assert.equal(result.status, 'completed');
    assert.equal(result.item.assetId, upload.assetId);
    assert.equal(result.item.folderId, folder.folderId);
    assert.equal(result.item.name, file.filename);
    assert.equal(result.item.mediaType, file.contentType.split('/')[0]);
    assert.equal(result.item.revision, 1);
    const reads = report.reads.filter((read) => read.assetId === upload.assetId);
    assert.deepEqual(
      reads,
      file.contentType.startsWith('image/')
        ? [{ method: 'readImage', assetId: upload.assetId, size: file.bytes.length }]
        : [],
    );
    const heads = report.heads.filter((entry) => entry.assetId === upload.assetId);
    assert.equal(heads.length, 1, 'PERSONAL_LIBRARY_LIVE_SINGLE_HEAD_CHECK');
    assert.equal(heads[0]!.key, uploadKey);
    completed.push(result);
    await record({
      action: 'upload-completed',
      assetId: upload.assetId,
      libraryItemId: result.item.libraryItemId,
      folderId: folder.folderId,
      size: file.bytes.length,
      sha256: sha256(file.bytes),
      status: result.status,
    });
  }
  const first = completed[0]!;
  assert.deepEqual(
    await call<Completed>(`/personal-library/uploads/${first.item.assetId}/complete`, {}),
    first,
  );
  assert.deepEqual(
    await call<Completed>(
      `/personal-library/uploads/${first.item.assetId}`,
      undefined,
      200,
      'DELETE',
    ),
    first,
  );
  const ids = completed.map((result) => result.item.assetId);
  const persisted = await pool.query<{
    asset_id: string;
    size: number;
    state: string;
    binding_state: string;
    library_item_id: string;
    held: boolean;
  }>(
    `SELECT a.id AS asset_id,a.size_bytes::integer AS size,a.state,u.state AS binding_state,
       u.library_item_id,EXISTS(SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=a.owner_id
         AND h.asset_id=a.id AND h.holder_type='personal_item'
         AND h.holder_id=u.library_item_id::text) AS held
     FROM mio_assets a JOIN mio_personal_uploads u ON u.asset_id=a.id AND u.owner_id=a.owner_id
     WHERE a.owner_id=$1 AND a.id=ANY($2::uuid[])`,
    [ownerId, ids],
  );
  assert.equal(persisted.rowCount, files.length);
  for (const row of persisted.rows) {
    assert.equal(row.state, 'ready');
    assert.equal(row.binding_state, 'completed');
    assert(row.held);
  }
  const noHistory = await pool.query(
    'SELECT id FROM mio_asset_history WHERE owner_id=$1 AND asset_id=ANY($2::uuid[])',
    [ownerId, ids],
  );
  assert.equal(noHistory.rowCount, 0, 'PERSONAL_LIBRARY_LIVE_UPLOAD_MUST_NOT_CREATE_HISTORY');
  const resolved = await call<{ assets: Resolved[] }>('/assets/resolve', { assetIds: ids });
  assert.equal(resolved.assets.length, ids.length);
  for (const [index, item] of resolved.assets.entries()) {
    const file = files[index]!;
    assert.equal(item.assetId, ids[index]);
    assert.equal(item.available, true);
    assert.equal(item.size, file.bytes.length);
    assert.equal(item.contentType, file.contentType);
    assert.equal(item.expiresIn, 600);
    assert.notEqual(item.originalUrl, item.downloadUrl);
    await download(
      item.downloadUrl,
      item.assetId,
      file.bytes.length,
      sha256(file.bytes),
      'attachment',
    );
  }
  const original = resolved.assets[0]!;
  inlineChecks.push({
    asset: original,
    size: files[0]!.bytes.length,
    digest: sha256(files[0]!.bytes),
  });
  const privateUrl = new URL(original.originalUrl);
  privateUrl.search = '';
  const anonymous = await fetch(privateUrl, {
    method: 'HEAD',
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  await record({
    action: 'unsigned-private-head',
    assetId: original.assetId,
    status: anonymous.status,
  });
  assert.equal(anonymous.status, 403, 'PERSONAL_LIBRARY_LIVE_PRIVATE_OBJECT_REQUIRED');
  const videoIds = [ids[3]!, ids[5]!];
  const intents = await pool.query<{ asset_id: string; profile: string }>(
    'SELECT asset_id,profile FROM mio_asset_derivative_intents WHERE owner_id=$1 AND asset_id=ANY($2::uuid[])',
    [ownerId, videoIds],
  );
  for (const id of videoIds)
    assert.deepEqual(
      intents.rows
        .filter((row) => row.asset_id === id)
        .map((row) => row.profile)
        .sort(),
      ['ordinary', 'poster'],
    );
  const listed = await call<{ items: LibraryItem[]; nextCursor: string | null }>(
    `/personal-library/nodes?folderId=${folder.folderId}&limit=100`,
  );
  assert.equal(listed.nextCursor, null);
  assert.deepEqual(listed.items.map((item) => item.assetId).sort(), [...ids].sort());
  return completed;
}

async function rejectedUploads(call: HttpCall, pool: Pool, ownerId: string, files: Sample[]) {
  const valid = { filename: 'check.png', contentType: 'image/png', size: files[2]!.bytes.length };
  const invalid = [
    { ...valid, size: 0 },
    { ...valid, size: MAX_BYTES + 1 },
    { ...valid, filename: 'check.webp' },
    { ...valid, contentType: 'image/jpeg' },
    { filename: valid.filename, size: valid.size },
    { ...valid, contentType: '' },
    { ...valid, contentType: 'application/octet-stream' },
  ];
  for (const file of invalid) await call('/personal-library/uploads', { files: [file] }, 400);
  await call('/personal-library/uploads', { targetFolderId: randomUUID(), files: [valid] }, 404);
  // The lower byte bound is an admission rule, not a claim that one byte can encode valid media.
  const tiny = await call<{ items: Upload[] }>(
    '/personal-library/uploads',
    {
      files: [{ filename: 'one.mp3', contentType: 'audio/mpeg', size: 1 }],
    },
    201,
  );
  const cancelled = await call<Cancelled>(
    `/personal-library/uploads/${tiny.items[0]!.assetId}`,
    undefined,
    200,
    'DELETE',
  );
  assert.equal(cancelled.status, 'cancelled');
  await call(`/personal-library/uploads/${tiny.items[0]!.assetId}/complete`, {}, 409);
  const missing = await call<{ items: Upload[] }>(
    '/personal-library/uploads',
    {
      files: [{ filename: 'missing.png', contentType: 'image/png', size: files[2]!.bytes.length }],
    },
    201,
  );
  const missingUpload = missing.items[0]!;
  assert.deepEqual(missingUpload.uploadHeaders, DIRECT_UPLOAD_HEADERS);
  const missingError = await call<{ error: { code: string } }>(
    `/personal-library/uploads/${missingUpload.assetId}/complete`,
    {},
    409,
  );
  assert.equal(missingError.error.code, 'ASSET_UPLOAD_NOT_FOUND');
  assert.equal(
    (
      await call<Cancelled>(
        `/personal-library/uploads/${missingUpload.assetId}`,
        undefined,
        200,
        'DELETE',
      )
    ).status,
    'cancelled',
  );
  const mismatch = await call<{ items: Upload[] }>(
    '/personal-library/uploads',
    {
      files: [
        { filename: 'mismatch.jpg', contentType: 'image/jpeg', size: files[0]!.bytes.length },
      ],
    },
    201,
  );
  const mismatchUpload = mismatch.items[0]!;
  await put(mismatchUpload, files[0]!);
  await pool.query('UPDATE mio_assets SET size_bytes=size_bytes+1 WHERE owner_id=$1 AND id=$2', [
    ownerId,
    mismatchUpload.assetId,
  ]);
  const mismatchError = await call<{ error: { code: string } }>(
    `/personal-library/uploads/${mismatchUpload.assetId}/complete`,
    {},
    409,
  );
  assert.equal(mismatchError.error.code, 'ASSET_SIZE_MISMATCH');
  assert.equal(
    (
      await call<Cancelled>(
        `/personal-library/uploads/${mismatchUpload.assetId}`,
        undefined,
        200,
        'DELETE',
      )
    ).status,
    'cancelled',
  );
  return [tiny.items[0]!.assetId, missingUpload.assetId, mismatchUpload.assetId];
}

async function cancellationAndFolder(call: HttpCall, pool: Pool, ownerId: string, file: Sample) {
  const created = await call<{ items: Upload[] }>(
    '/personal-library/uploads',
    {
      files: [{ filename: file.filename, contentType: file.contentType, size: file.bytes.length }],
    },
    201,
  );
  const upload = created.items[0]!;
  await put(upload, file);
  const [completion, cancellation] = await Promise.all([
    call<Completed | { error: { code: string } }>(
      `/personal-library/uploads/${upload.assetId}/complete`,
      {},
      0,
    ),
    call<Completed | Cancelled>(
      `/personal-library/uploads/${upload.assetId}`,
      undefined,
      200,
      'DELETE',
    ),
  ]);
  if (cancellation.status === 'completed') {
    assert('status' in completion && completion.status === 'completed');
    assert.deepEqual(completion, cancellation);
  } else {
    assert('error' in completion);
    assert.equal(completion.error.code, 'ASSET_CANCELLED');
  }
  await record({
    action: 'cancel-complete-race',
    assetId: upload.assetId,
    status: cancellation.status,
  });
  const folder = await call<Folder>('/personal-library/folders', { name: `删除目标-${runId}` });
  const pending = await call<{ items: Upload[] }>(
    '/personal-library/uploads',
    {
      targetFolderId: folder.folderId,
      files: [{ filename: file.filename, contentType: file.contentType, size: file.bytes.length }],
    },
    201,
  );
  await put(pending.items[0]!, file);
  await call('/personal-library/deletions', {
    requestId: randomUUID(),
    items: [{ kind: 'folder', folderId: folder.folderId, baseRevision: folder.revision }],
  });
  const error = await call<{ error: { code: string } }>(
    `/personal-library/uploads/${pending.items[0]!.assetId}/complete`,
    {},
    409,
  );
  assert.equal(error.error.code, 'FOLDER_NOT_ACTIVE');
  await call(
    '/personal-library/uploads',
    {
      targetFolderId: folder.folderId,
      files: [{ filename: file.filename, contentType: file.contentType, size: file.bytes.length }],
    },
    409,
  );
  await call(`/personal-library/uploads/${pending.items[0]!.assetId}`, undefined, 200, 'DELETE');
  const bound = await pool.query(
    'SELECT id FROM mio_personal_items WHERE owner_id=$1 AND asset_id=$2',
    [ownerId, pending.items[0]!.assetId],
  );
  assert.equal(bound.rowCount, 0, 'PERSONAL_LIBRARY_LIVE_MUST_NOT_FALL_BACK_TO_ROOT');
  return [
    pending.items[0]!.assetId,
    ...(cancellation.status === 'cancelled' ? [upload.assetId] : []),
  ];
}

/** Real worker/ffmpeg/COS and A-side result confirmation; only delivery transport is substituted.
 * A targeted outbox lease cannot claim other dev owners' work. No retry command is delivered.
 */
async function computeClosure(
  call: HttpCall,
  pool: Pool,
  ownerId: string,
  inputAssetId: string,
  folderId: string,
  objects: AssetObjectStore,
  config: NonNullable<ReturnType<typeof readAssetConfig>>,
  expose: (handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>) => void,
  identity: Awaited<ReturnType<typeof createAuthentication>>['identity'],
  origin: string,
) {
  const originalConnect = ComputeBroker.connect;
  const store = new ComputeStore(pool);
  // The probe owns this pool; the outer cleanup closes it after all library observations.
  store.close = async () => {};
  const finished = Promise.withResolvers<void>();
  void finished.promise.catch(() => {});
  let selectedJobId: string | undefined;
  let delivered = false;
  let acknowledged = false;
  let success: Extract<ComputeResultV1, { state: 'succeeded' }> | undefined;
  let receive: ((result: ComputeResultV1) => Promise<void>) | undefined;
  store.claim = () => {
    if (!selectedJobId || delivered) return Promise.resolve(undefined);
    return computeTransaction(pool, async (client) => {
      await lockComputeCapacity(client);
      const lease = randomUUID();
      const row = (
        await client.query<{ command: ComputeCommandV1 }>(
          `UPDATE mio_compute_outbox o SET lease_id=$1,lease_until=now()+interval '2 minutes'
         FROM mio_compute_jobs j WHERE o.job_id=j.id AND j.id=$2 AND j.owner_id=$3
           AND j.attempt=1 AND o.sent_at IS NULL AND (o.lease_until IS NULL OR o.lease_until<=now())
         RETURNING o.command`,
          [lease, selectedJobId, ownerId],
        )
      ).rows[0];
      if (!row) return;
      delivered = true;
      return { command: row.command, lease };
    });
  };
  const workerDirectory = resolve(runtimeDirectory, 'worker');
  await mkdir(workerDirectory, { mode: 0o700 });
  const journal = new Journal(workerDirectory, `library-live-${runId}`, true);
  const workerObjects = new ObjectStore(config);
  const uploadOutput = workerObjects.upload.bind(workerObjects);
  let outputPuts = 0;
  workerObjects.upload = async (...args) => {
    assert.equal(outputPuts++, 0, 'PERSONAL_LIBRARY_LIVE_COMPUTE_OUTPUT_PUT_BUDGET');
    return uploadOutput(...args);
  };
  const worker = new Worker(
    journal,
    workerObjects,
    {
      async publish(result) {
        await record({
          action: 'compute-result',
          jobId: result.jobId,
          attemptId: result.attemptId,
          messageId: result.messageId,
          status: result.state,
          ...(result.state === 'succeeded'
            ? {
                size: result.output.sizeBytes,
                sha256: result.output.sha256,
                objectKeySha256: sha256(result.output.key),
              }
            : {}),
        });
        assert(receive, 'PERSONAL_LIBRARY_LIVE_COMPUTE_RECEIVER');
        await receive(result);
        if (result.state === 'succeeded') success = result;
        else assert.equal(result.state, 'running', 'PERSONAL_LIBRARY_LIVE_COMPUTE_FAILED_NO_RETRY');
      },
    },
    workerDirectory,
  );
  ComputeBroker.connect = async () =>
    ({
      onClose() {},
      async consume(receiver: (result: ComputeResultV1) => Promise<void>) {
        receive = receiver;
      },
      async publish(command: ComputeCommandV1) {
        assert.equal(command.jobId, selectedJobId);
        assert.equal(command.attempt, 1);
        await record({
          action: 'compute-command-dispatch',
          jobId: command.jobId,
          attemptId: command.attemptId,
          messageId: command.messageId,
          status: 'dispatched',
        });
        try {
          await worker.handle(command, () => {
            acknowledged = true;
          });
          finished.resolve();
        } catch (error) {
          finished.reject(error);
          throw error;
        }
      },
      async close() {},
    }) as unknown as ComputeBroker;
  const service = createComputeService(store, objects, {
    brokerURL: 'amqp://in-process.invalid/unused',
    brokerUser: 'in-process',
    expectedResultUser: 'in-process',
  });
  expose(createComputeHandler(service, identity, [origin]));
  const deadline = setTimeout(() => {
    worker.stop();
    finished.reject(new Error('PERSONAL_LIBRARY_LIVE_COMPUTE_DEADLINE'));
  }, 90_000);
  try {
    const created = await call<{ jobId: string }>(
      '/compute/jobs',
      {
        requestId: randomUUID(),
        assetId: inputAssetId,
      },
      202,
    );
    selectedJobId = created.jobId;
    await finished.promise;
    assert(success && acknowledged, 'PERSONAL_LIBRARY_LIVE_COMPUTE_NOT_CONFIRMED');
    assert.equal(outputPuts, 1);
    const job = await call<{ status: string; resultAssetId: string }>(
      '/compute/jobs/' + selectedJobId,
    );
    assert.equal(job.status, 'succeeded');
    const history = await call<{
      items: {
        historyId: string;
        assetId: string;
        mediaType: string;
        completedAt: string | null;
        displayPrompt: string | null;
        sourceSnapshot: { jobId?: string };
      }[];
    }>('/asset-history?mediaType=video&limit=100');
    const item = history.items.find((row) => row.assetId === job.resultAssetId);
    assert(item, 'PERSONAL_LIBRARY_LIVE_COMPUTE_HISTORY_MISSING');
    assert.equal(item.mediaType, 'video');
    assert.equal(item.displayPrompt, null);
    assert(item.completedAt && Number.isFinite(Date.parse(item.completedAt)));
    assert.equal(item.sourceSnapshot.jobId, selectedJobId);
    assert(receive);
    await receive(success); // Exact redelivery does not transcode, upload or create a second history.
    const count = await pool.query<{ count: number }>(
      `SELECT count(*)::integer AS count FROM mio_asset_history WHERE owner_id=$1
       AND producer_kind='compute.transcode' AND business_task_id=$2`,
      [ownerId, selectedJobId],
    );
    assert.equal(count.rows[0]!.count, 1);
    const resolved = await call<{ assets: Resolved[] }>('/assets/resolve', {
      assetIds: [job.resultAssetId],
    });
    const output = resolved.assets[0]!;
    assert.equal(output.available, true);
    inlineChecks.push({
      asset: output,
      size: success.output.sizeBytes,
      digest: success.output.sha256,
    });
    await download(
      output.downloadUrl,
      output.assetId,
      success.output.sizeBytes,
      success.output.sha256,
      'attachment',
    );
    const request = {
      requestId: randomUUID(),
      targetFolderId: folderId,
      sources: [{ kind: 'generation_history', historyId: item.historyId }],
    };
    const saved = await call<{ items: LibraryItem[] }>('/personal-library/saves', request);
    assert.deepEqual(await call('/personal-library/saves', request), saved);
    const second = await call<{ items: LibraryItem[] }>('/personal-library/saves', {
      ...request,
      requestId: randomUUID(),
    });
    assert.equal(saved.items[0]!.assetId, job.resultAssetId);
    assert.equal(second.items[0]!.assetId, job.resultAssetId);
    assert.notEqual(saved.items[0]!.libraryItemId, second.items[0]!.libraryItemId);
    await record({
      action: 'compute-history-resolve-save',
      jobId: selectedJobId,
      assetId: job.resultAssetId,
      historyId: item.historyId,
      libraryItemIds: [saved.items[0]!.libraryItemId, second.items[0]!.libraryItemId],
      status: 'pass',
    });
  } finally {
    clearTimeout(deadline);
    worker.stop();
    await worker.waitIdle();
    await service.close();
    ComputeBroker.connect = originalConnect;
    journal.close();
  }
}

let pool: Pool | undefined;
let auth: Awaited<ReturnType<typeof createAuthentication>> | undefined;
let uploads: ReturnType<typeof createPersonalUploads> | undefined;
let server: ReturnType<typeof createServer> | undefined;
try {
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  assert.equal(git('status', '--porcelain'), '', 'PERSONAL_LIBRARY_LIVE_CLEAN_CANDIDATE_REQUIRED');
  const commit = git('rev-parse', 'HEAD');
  const task = JSON.parse(await readFile(resolve('.work/tasks', TASK, 'state.json'), 'utf8')) as {
    stage: string;
    contractRevision: number;
    checkpoint?: { candidate: { commit: string; contractRevision: number } };
  };
  assert.equal(task.stage, 'C1_EVIDENCE_PENDING');
  assert.equal(task.checkpoint?.candidate.commit, commit);
  assert.equal(task.checkpoint?.candidate.contractRevision, task.contractRevision);
  report.candidate = { commit, contractRevision: task.contractRevision };
  await mkdir(resolve('.work/tasks', TASK, 'evidence'), { recursive: true, mode: 0o700 });
  await mkdir(evidenceDirectory, { mode: 0o700 });
  evidenceReady = true;
  await save();
  report.phase = 'fixtures';
  const files = await samples();
  report.phase = 'persistent-environment';
  const dev = await preparePersistentDevEnvironment(['auth', 'assets', 'compute']);
  const config = readAssetConfig(dev.runtimeEnv);
  assert(config, 'PERSONAL_LIBRARY_LIVE_COS_CONFIG_REQUIRED');
  // The retained dev environment keeps auth in mio_dev and media in its configured assets DB.
  // Do not redirect media into auth or require the two domains to share a database.
  assert.equal(new URL(dev.databaseUrl).pathname, '/mio_dev');
  const mediaDatabase = decodeURIComponent(new URL(config.databaseURL).pathname.slice(1));
  const authConfig = readAuthConfig({
    ...dev.runtimeEnv,
    MIO_AUTH_ALLOWED_ORIGINS: '[]',
    MIO_AUTH_SMS_ENABLED: 'false',
    MIO_AUTH_WECHAT_ENABLED: 'false',
  });
  assert(authConfig, 'PERSONAL_LIBRARY_LIVE_AUTH_CONFIG_REQUIRED');
  pool = new Pool({
    connectionString: config.databaseURL,
    max: 5,
    connectionTimeoutMillis: 5000,
    statement_timeout: 30_000,
    query_timeout: 35_000,
  });
  pool.on('error', () => {
    process.exitCode = 1;
  });
  const db = await pool.query<{ database: string }>('SELECT current_database() AS database');
  assert.equal(db.rows[0]!.database, mediaDatabase);
  await record({ action: 'database-target', status: 'configured-media-database-confirmed' });
  auth = await createAuthentication(authConfig);
  const objects = observeReads(createCosStorage(config));
  const library = new AssetLibraryStore(pool, {
    materials: false,
    derivatives: true,
    automaticDerivatives: true,
  });
  uploads = createPersonalUploads(new PersonalUploadStore(pool, true), objects);
  const personalHandler = createPersonalLibraryHandler(
    library.personal,
    auth.identity,
    [dev.origin],
    uploads,
  );
  const libraryHandler = createAssetLibraryHandler(
    createAssetLibraryService(library, objects, false),
    auth.identity,
    [dev.origin],
  );
  const authHandler = createAuthHandler(authConfig, auth);
  let computeHandler:
    ((request: IncomingMessage, response: ServerResponse) => Promise<void>) | undefined;
  server = createServer((request, response) => {
    const path = (request.url ?? '').split('?')[0]!;
    const handler = path.startsWith('/api/v1/personal-library/')
      ? personalHandler
      : path.startsWith('/api/v1/compute/')
        ? computeHandler
        : path === '/api/v1/assets/resolve' || path.startsWith('/api/v1/asset-history')
          ? libraryHandler
          : path.startsWith('/api/auth/') || path === '/api/v1/me'
            ? authHandler
            : undefined;
    if (!handler) {
      response.writeHead(404).end();
      return;
    }
    void handler(request, response).catch(() => {
      response.destroy();
    });
  });
  server.listen(Number(new URL(dev.origin).port), '127.0.0.1');
  await once(server, 'listening');
  report.phase = 'retained-owner';
  const owner = await authenticateOrCreateRetainedDevOwner(
    dev.origin,
    process.argv[2]
      ? await parseLiveAuthInput(process.argv[2])
      : { kind: 'apiKey', apiKey: 'unused' },
    'personal-library',
  );
  await record({ action: 'retained-owner', ownerId: owner.userId, status: 'authenticated' });
  const call: HttpCall = async <T>(
    path: string,
    body?: unknown,
    expected = 200,
    method = body === undefined ? 'GET' : 'POST',
  ): Promise<T> => {
    await record({ action: 'http-dispatch', method, path });
    const response = await fetch(dev.origin + '/api/v1' + path, {
      method,
      headers: {
        origin: dev.origin,
        cookie: owner.cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(80_000),
    });
    await record({ action: 'http', method, path, status: response.status });
    // Only the cancel/complete race has two specified outcomes, both asserted after the row-lock decision.
    if (expected === 0) assert(response.status === 200 || response.status === 409);
    else assert.equal(response.status, expected, 'PERSONAL_LIBRARY_LIVE_HTTP_STATUS');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const value = (await response.json()) as T;
    if (path === '/personal-library/uploads' && response.status === 201) {
      for (const upload of (value as { items: Upload[] }).items) {
        const url = new URL(upload.uploadUrl);
        assert.equal(url.protocol, 'https:');
        assert.equal(url.hostname, `${config.bucket}.cos.${config.region}.myqcloud.com`);
        await record({ action: 'upload-admitted', assetId: upload.assetId, status: 'pending' });
      }
    }
    return value;
  };
  const folder = await call<Folder>('/personal-library/folders', { name: `私有COS实证-${runId}` });
  report.phase = 'five-suffix-and-exact-boundary';
  const completed = await positiveUploads(call, pool, owner.userId, folder, files);
  report.phase = 'rejected-input-and-head';
  const cancelledIds = await rejectedUploads(call, pool, owner.userId, files);
  report.phase = 'cancel-complete-and-target-deletion';
  cancelledIds.push(...(await cancellationAndFolder(call, pool, owner.userId, files[0]!)));
  const cancelled = await pool.query<{
    asset_id: string;
    state: string;
    item_count: number;
    recycle_count: number;
  }>(
    `SELECT u.asset_id,u.state,(SELECT count(*)::integer FROM mio_personal_items i
       WHERE i.owner_id=u.owner_id AND i.asset_id=u.asset_id) AS item_count,
       (SELECT count(*)::integer FROM mio_recycle_members r
       WHERE r.owner_id=u.owner_id AND r.asset_id=u.asset_id) AS recycle_count
     FROM mio_personal_uploads u WHERE u.owner_id=$1 AND u.asset_id=ANY($2::uuid[])`,
    [owner.userId, cancelledIds],
  );
  assert.equal(cancelled.rowCount, cancelledIds.length);
  for (const row of cancelled.rows) {
    assert.equal(row.state, 'cancelled');
    assert.equal(row.item_count, 0);
    assert.equal(row.recycle_count, 0);
  }
  assert.equal(
    report.reads.length,
    files.filter((file) => file.contentType.startsWith('image/')).length,
  );
  report.phase = 'single-real-compute-history';
  await computeClosure(
    call,
    pool,
    owner.userId,
    completed[3]!.item.assetId,
    folder.folderId,
    objects,
    config,
    (handler) => {
      computeHandler = handler;
    },
    auth.identity,
    dev.origin,
  );
  report.phase = 'inline-preview';
  for (const check of inlineChecks)
    await download(
      check.asset.originalUrl,
      check.asset.assetId,
      check.size,
      check.digest,
      'inline',
    );
  report.phase = 'complete';
  report.status = 'pass';
  await save();
  console.log(`PERSONAL_LIBRARY_LIVE_PASS evidence=${resolve(evidenceDirectory, 'report.json')}`);
} catch (error) {
  report.status = 'fail-or-unknown';
  const message = error instanceof Error ? error.message : '';
  report.failureCode = /^(?:PERSONAL_LIBRARY_LIVE_[A-Z_]+|DEV_[A-Z_]+|ERR_ASSERTION)$/.test(message)
    ? message
    : 'PERSONAL_LIBRARY_LIVE_FAILURE_DETAILS_REDACTED';
  if (evidenceReady) await save();
  console.error(`PERSONAL_LIBRARY_LIVE_FAILED phase=${report.phase} code=${report.failureCode}`);
  process.exitCode = 1;
} finally {
  if (server?.listening)
    await new Promise<void>((done, fail) =>
      server!.close((error) => (error ? fail(error) : done())),
    );
  await uploads?.close();
  await auth?.close();
  await pool?.end();
}
