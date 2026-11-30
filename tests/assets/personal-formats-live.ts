import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { utcISOString } from '@mio/foundation/time';
import { checkAssetSchema } from '../../src/assets/schema.ts';
import { checkAssetLibrarySchema } from '../../src/asset-library/schema.ts';
import { checkPersonalLibrarySchema } from '../../src/asset-library/personal-schema.ts';
import { MAX_PERSONAL_UPLOAD_BYTES } from '../../src/asset-library/personal-upload-files.ts';
import {
  authenticateOrCreateRetainedDevOwner,
  createPersistentDevProfileController,
  installRetainedDevProbeInterrupt,
  parseLiveAuthInput,
  preparePersistentDevEnvironment,
} from '../support/local-dev-live.ts';
import {
  assertPersonalLibraryLiveCors,
  personalLibraryLiveBrowserOrigin,
  personalLibraryLiveEnvironment,
  personalLibraryLiveTargets,
} from './personal-live-targets.ts';
import {
  personalFormatSamples,
  assertPersonalFormatResolveDenied,
  assertPersonalFormatSignatureBudget,
} from './personal-formats-live-support.ts';

// Opt-in retained dev probe. Requires an existing login with a real generated history entry.
if (process.env.MIO_RUN_PERSONAL_FORMATS_LIVE !== 'yes')
  throw new Error('PERSONAL_FORMATS_LIVE_REQUIRES_EXPLICIT_TEST_ENV');
if (process.argv.length !== 3) throw new Error('LIVE_LOGIN_FILE_REQUIRED');

type FileView = {
  libraryItemId: string;
  assetId: string;
  name: string;
  revision: string;
  folderId: string | null;
};
type Ticket = {
  index: number;
  assetId: string;
  uploadId: string;
  uploadUrl: string;
  uploadHeaders: Record<string, string>;
  uploadExpiresAt: string;
};
type History = {
  historyId: string;
  assetId: string;
  displayName: string;
  revision: string;
  completedAt: string | null;
  original: { sizeBytes: number; downloadUrl: string | null };
};
let phase = 'environment';
let reportPath: string | undefined;
let observer: Pool | undefined;
let runtime: Awaited<ReturnType<typeof createPersistentDevProfileController>> | undefined;
let stopping: Promise<void> | undefined;
const stopProfile = () => {
  if (!runtime) return Promise.resolve();
  return (stopping ??= runtime.stop());
};
const interrupt = installRetainedDevProbeInterrupt(stopProfile);
const startProfile = async () => {
  interrupt.signal.throwIfAborted();
  await stopProfile();
  interrupt.signal.throwIfAborted();
  stopping = undefined;
  await runtime!.start();
  interrupt.signal.throwIfAborted();
};
const signal = (milliseconds: number) =>
  AbortSignal.any([interrupt.signal, AbortSignal.timeout(milliseconds)]);
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const report: Record<string, unknown> = {
  startedAt: utcISOString(),
  environment: 'mio_dev',
  implementationOnly: true,
  ok: false,
};
const save = async () => {
  if (reportPath)
    await writeFile(reportPath, JSON.stringify({ ...report, phase }, null, 2) + '\n', {
      mode: 0o600,
    });
};
try {
  const input = await parseLiveAuthInput(process.argv[2]!);
  assert.equal(input.kind, 'login', 'LIVE_EXISTING_LOGIN_REQUIRED');
  const dev = await preparePersistentDevEnvironment([]);
  interrupt.signal.throwIfAborted();
  const env = personalLibraryLiveEnvironment(dev.runtimeEnv, dev.host);
  const { assets } = personalLibraryLiveTargets(
    dev.databaseUrl,
    env.MIO_ASSETS_DATABASE_URL,
    Number(dev.values.MIO_LOCAL_POSTGRES_PORT),
  );
  const browserOrigin = personalLibraryLiveBrowserOrigin(
    dev.values.MIO_AUTH_ALLOWED_ORIGINS,
    process.env.MIO_PERSONAL_LIBRARY_LIVE_ORIGIN,
  );
  const runId = createId();
  const directory = resolve('.runtime/dev/personal-format-probes', runId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  reportPath = resolve(directory, 'report.json');
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
  const status = spawnSync('git', ['status', '--porcelain'], { encoding: 'utf8' });
  assert(head.status === 0 && status.status === 0, 'LIVE_GIT');
  report.runId = runId;
  report.code = {
    commit: head.stdout.trim(),
    dirty: status.stdout.length > 0,
    probeSha256: digest(await readFile(import.meta.filename)),
    pluginSha256: digest(await readFile('dist/plugin.js')),
  };
  phase = 'schema';
  await save();
  observer = new Pool({
    connectionString: assets.href,
    max: 1,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
    options: '-c default_transaction_read_only=on',
  });
  observer.on('error', () => {
    report.databaseConnectionError = true;
  });
  await checkAssetSchema(observer);
  await checkAssetLibrarySchema(observer);
  await checkPersonalLibrarySchema(observer);
  env.DSH_HOME = resolve(directory, 'dsh');
  env.DSH_AGENTS_HOME = resolve(env.DSH_HOME, 'agents');
  runtime = await createPersistentDevProfileController(
    env,
    dev.origin,
    resolve(directory, 'profile.log'),
  );
  phase = 'profile';
  await save();
  await startProfile();
  let owner = await authenticateOrCreateRetainedDevOwner(runtime.origin, input, 'personal-formats');
  report.ownerId = owner.userId;
  const call = (path: string, method = 'GET', body?: unknown, cookie = owner.cookie) =>
    fetch(runtime!.origin + path, {
      method,
      headers: {
        origin: browserOrigin,
        cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: signal(90000),
    });
  const json = async <T>(response: Response, expected = 200): Promise<T> => {
    assert.equal(response.status, expected, 'LIVE_HTTP_STATUS');
    return (await response.json()) as T;
  };
  const cosUrl = (value: string) => {
    const url = new URL(value);
    assert(
      url.protocol === 'https:' &&
        url.hostname === env.MIO_COS_BUCKET + '.cos.' + env.MIO_COS_REGION + '.myqcloud.com',
      'LIVE_COS_HOST',
    );
    return url;
  };
  const readSigned = async (value: string, expectedSize: number) => {
    assert(expectedSize > 0 && expectedSize <= MAX_PERSONAL_UPLOAD_BYTES, 'LIVE_READ_BUDGET');
    const response = await fetch(cosUrl(value), { redirect: 'error', signal: signal(60000) });
    assert.equal(response.status, 200, 'LIVE_SIGNED_READ');
    const reader = response.body!.getReader();
    const hash = createHash('sha256');
    let bytes = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > expectedSize) {
        await reader.cancel();
        throw new Error('LIVE_ORIGINAL_SIZE');
      }
      hash.update(part.value);
    }
    assert.equal(bytes, expectedSize, 'LIVE_ORIGINAL_SIZE');
    return hash.digest('hex');
  };
  const history = async (cookie = owner.cookie) =>
    await json<{ items: History[] }>(
      await call('/api/v1/asset-history?limit=100', 'GET', undefined, cookie),
    );
  const initialHistory = await history();
  const source = initialHistory.items.find(
    (item) => item.original.downloadUrl && item.original.sizeBytes <= MAX_PERSONAL_UPLOAD_BYTES,
  );
  assert(source?.original.downloadUrl, 'LIVE_GENERATED_HISTORY_REQUIRED');
  const sourceHash = await readSigned(source.original.downloadUrl, source.original.sizeBytes);
  report.source = {
    historyId: source.historyId,
    assetId: source.assetId,
    bytes: source.original.sizeBytes,
    sha256: sourceHash,
  };
  const other = await authenticateOrCreateRetainedDevOwner(
    runtime.origin,
    { kind: 'apiKey', apiKey: 'unused' },
    'personal-formats-other',
  );
  phase = 'generated-save';
  await save();
  const folder = await json<{ folderId: string }>(
    await call('/api/v1/personal-library/folders', 'POST', {
      requestId: createId(),
      name: '格式验证 ' + runId,
    }),
  );
  report.folderId = folder.folderId;
  const saveRequest = {
    requestId: createId(),
    folderId: folder.folderId,
    sources: [
      { kind: 'generation_history', historyId: source.historyId },
      { kind: 'generation_history', historyId: source.historyId },
    ],
  };
  const saved = await json<{ items: FileView[] }>(
    await call('/api/v1/personal-library/saves', 'POST', saveRequest),
  );
  assert.equal(saved.items.length, 1, 'LIVE_SAVE_DEDUPLICATED');
  assert.deepEqual(
    await json(await call('/api/v1/personal-library/saves', 'POST', saveRequest)),
    saved,
    'LIVE_SAVE_REPLAY',
  );
  const second = await json<{ items: FileView[] }>(
    await call('/api/v1/personal-library/saves', 'POST', { ...saveRequest, requestId: createId() }),
  );
  assert.notEqual(
    second.items[0]!.libraryItemId,
    saved.items[0]!.libraryItemId,
    'LIVE_INDEPENDENT_SAVE',
  );
  assert.equal(second.items[0]!.assetId, source.assetId, 'LIVE_SHARED_ORIGINAL');
  assert.equal(
    (
      await call(
        '/api/v1/personal-library/saves',
        'POST',
        { ...saveRequest, requestId: createId(), folderId: null },
        other.cookie,
      )
    ).status,
    404,
    'LIVE_OTHER_SOURCE_DENIED',
  );
  const renamed = await json<FileView>(
    await call('/api/v1/personal-library/items/' + saved.items[0]!.libraryItemId, 'PATCH', {
      baseRevision: saved.items[0]!.revision,
      name: '中文独立副本-' + runId,
    }),
  );
  const copyRequest = {
    requestId: createId(),
    targetFolderId: folder.folderId,
    items: [{ kind: 'file', libraryItemId: renamed.libraryItemId, revision: renamed.revision }],
  };
  const copied = await json<{ items: FileView[] }>(
    await call('/api/v1/personal-library/copies', 'POST', copyRequest),
  );
  assert.deepEqual(
    await json(await call('/api/v1/personal-library/copies', 'POST', copyRequest)),
    copied,
    'LIVE_COPY_REPLAY',
  );
  const savedIds = [
    renamed.libraryItemId,
    second.items[0]!.libraryItemId,
    copied.items[0]!.libraryItemId,
  ];
  assert.equal(new Set(savedIds).size, 3, 'LIVE_INDEPENDENT_LOGICAL_IDS');
  assert(
    [renamed, second.items[0]!, copied.items[0]!].every((item) => item.assetId === source.assetId),
    'LIVE_SAVE_COPY_SHARED_ORIGINAL',
  );
  report.savedItemIds = savedIds;
  report.saveRequestId = saveRequest.requestId;
  const found = await json<{ items: FileView[] }>(
    await call('/api/v1/personal-library/search?q=' + encodeURIComponent('中文独立副本-' + runId)),
  );
  assert.deepEqual(
    found.items.map((item) => item.libraryItemId).sort(),
    [renamed.libraryItemId, copied.items[0]!.libraryItemId].sort(),
    'LIVE_CHINESE_SEARCH',
  );
  const originalSave = (
    await json<{ items: FileView[] }>(
      await call('/api/v1/personal-library/nodes?folderId=' + folder.folderId),
    )
  ).items.find((item) => item.libraryItemId === second.items[0]!.libraryItemId);
  assert.equal(originalSave?.name, second.items[0]!.name, 'LIVE_RENAME_ISOLATION');
  phase = 'format-samples';
  await save();
  const samples = await personalFormatSamples(directory, dev.host, runId);
  const files = samples.map((sample) => ({
    filename: sample.filename,
    contentType: sample.reported,
    size: sample.bytes.length,
  }));
  const batch = {
    requestId: createId(),
    folderId: folder.folderId,
    files: [
      ...files,
      { filename: runId + '-one.mp4', contentType: 'video/mp4', size: 1 },
      { filename: runId + '-bad.png', contentType: 'image/png', size: samples[3]!.bytes.length },
      { filename: 'zero.mp3', size: 0 },
      { filename: 'large.mp4', size: MAX_PERSONAL_UPLOAD_BYTES + 1 },
      { filename: 'wrong.png', contentType: 'video/mp4', size: 1 },
    ],
  };
  phase = 'initialize';
  await save();
  const initialized = await json<{
    items: (Ticket | { index: number; error: { code: string } })[];
  }>(await call('/api/v1/personal-library/uploads', 'POST', batch));
  assert.equal(initialized.items.length, 11, 'LIVE_BATCH_COUNT');
  assert.deepEqual(
    await json(await call('/api/v1/personal-library/uploads', 'POST', batch)),
    initialized,
    'LIVE_BATCH_REPLAY',
  );
  for (const [index, code] of [
    [8, 'UPLOAD_SIZE_INVALID'],
    [9, 'UPLOAD_SIZE_INVALID'],
    [10, 'UPLOAD_TYPE_INVALID'],
  ] as const)
    assert.deepEqual(
      initialized.items[index],
      { index, error: { code } },
      'LIVE_ADMISSION_BOUNDARY',
    );
  const tickets = initialized.items.slice(0, 8).map((item) => {
    assert('uploadId' in item, 'LIVE_TICKET');
    return item;
  });
  report.uploadRequestId = batch.requestId;
  report.sessions = tickets.map(({ index, assetId, uploadId }) => ({ index, assetId, uploadId }));
  const uploaded: { ticket: Ticket; item: FileView; bytes: number; sha256: string }[] = [];
  report.uploads = uploaded;
  phase = 'direct-puts';
  await save();
  for (let begin = 0; begin < tickets.length; begin += 2) {
    const results = await Promise.allSettled(
      tickets.slice(begin, begin + 2).map(async (ticket, offset) => {
        const index = begin + offset;
        const sample = samples[index];
        const data = sample?.bytes ?? (index === 6 ? Buffer.alloc(1) : samples[3]!.bytes);
        const mime = sample?.mime ?? (index === 6 ? 'video/mp4' : 'image/png');
        assertPersonalFormatSignatureBudget(ticket.uploadExpiresAt);
        const url = cosUrl(ticket.uploadUrl);
        const cors = await fetch(url, {
          method: 'OPTIONS',
          headers: {
            origin: browserOrigin,
            'access-control-request-method': 'PUT',
            'access-control-request-headers': 'content-type,x-cos-acl',
          },
          redirect: 'error',
          signal: signal(10000),
        });
        assertPersonalLibraryLiveCors({
          origin: browserOrigin,
          status: cors.status,
          allowOrigin: cors.headers.get('access-control-allow-origin'),
          allowMethods: cors.headers.get('access-control-allow-methods'),
          allowHeaders: cors.headers.get('access-control-allow-headers'),
        });
        await cors.body?.cancel();
        assertPersonalFormatSignatureBudget(ticket.uploadExpiresAt);
        const put = await fetch(url, {
          method: 'PUT',
          headers: { ...ticket.uploadHeaders, origin: browserOrigin, 'content-type': mime },
          body: data,
          redirect: 'error',
          signal: signal(60000),
        });
        await put.body?.cancel();
        assert.equal(put.status, 200, 'LIVE_COS_PUT');
      }),
    );
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
  for (const [index, ticket] of tickets.entries()) {
    phase = 'confirm-' + index;
    await save();
    assert.equal(
      (await call('/api/v1/assets/' + ticket.assetId + '/complete', 'POST', {})).status,
      409,
      'LIVE_GENERIC_SCOPE_DENIED',
    );
    assert.equal(
      (
        await call(
          '/api/v1/personal-library/uploads/' + ticket.uploadId + '/complete',
          'POST',
          {},
          other.cookie,
        )
      ).status,
      404,
      'LIVE_OTHER_UPLOAD_DENIED',
    );
    const sample = samples[index];
    const data = sample?.bytes ?? (index === 6 ? Buffer.alloc(1) : samples[3]!.bytes);
    if (index >= samples.length) {
      const fail = await json<{ error: { code: string } }>(
        await call('/api/v1/personal-library/uploads/' + ticket.uploadId + '/complete', 'POST', {}),
        400,
      );
      assert.equal(fail.error.code, 'UPLOAD_FILE_INVALID', 'LIVE_BAD_CONTENT_DENIED');
      const repeated = await json<{ error: { code: string } }>(
        await call('/api/v1/personal-library/uploads/' + ticket.uploadId + '/complete', 'POST', {}),
        400,
      );
      assert.equal(repeated.error.code, fail.error.code, 'LIVE_FAILED_REPLAY');
      continue;
    }
    const complete = await json<{ state: string; item: FileView }>(
      await call('/api/v1/personal-library/uploads/' + ticket.uploadId + '/complete', 'POST', {}),
    );
    assert.equal(complete.state, 'completed', 'LIVE_COMPLETED');
    assert.deepEqual(
      await json(
        await call('/api/v1/personal-library/uploads/' + ticket.uploadId + '/complete', 'POST', {}),
      ),
      complete,
      'LIVE_COMPLETE_REPLAY',
    );
    const view = await json<{ downloadUrl: string }>(
      await call('/api/v1/assets/' + ticket.assetId),
    );
    const expected = digest(data);
    assert.equal(await readSigned(view.downloadUrl, data.length), expected, 'LIVE_ORIGINAL_DIGEST');
    const anonymous = cosUrl(view.downloadUrl);
    anonymous.search = '';
    const denied = await fetch(anonymous, { redirect: 'error', signal: signal(10000) });
    await denied.body?.cancel();
    assert.equal(denied.status, 403, 'LIVE_PRIVATE_ORIGINAL');
    // Keep only stable identities, never signed ticket URLs, in the retained report.
    uploaded.push({
      ticket: { ...ticket, uploadUrl: '' },
      item: complete.item,
      bytes: data.length,
      sha256: expected,
    });
  }
  phase = 'restart-login';
  await save();
  await stopProfile();
  await startProfile();
  owner = await authenticateOrCreateRetainedDevOwner(runtime.origin, input, 'personal-formats');
  assert.equal(owner.userId, report.ownerId, 'LIVE_RELOGIN_IDENTITY');
  const currentNodes = await json<{ items: FileView[] }>(
    await call('/api/v1/personal-library/nodes?folderId=' + folder.folderId),
  );
  for (const expected of [
    renamed,
    second.items[0]!,
    copied.items[0]!,
    ...uploaded.map((entry) => entry.item),
  ]) {
    const current = currentNodes.items.find(
      (item) => item.libraryItemId === expected.libraryItemId,
    );
    assert(current, 'LIVE_RESTART_ITEM_PRESENT');
    assert.deepEqual(
      {
        name: current.name,
        assetId: current.assetId,
        folderId: current.folderId,
        revision: current.revision,
      },
      {
        name: expected.name,
        assetId: expected.assetId,
        folderId: expected.folderId,
        revision: expected.revision,
      },
      'LIVE_RESTART_ITEM_METADATA',
    );
  }
  assert.deepEqual(
    await json(await call('/api/v1/personal-library/saves', 'POST', saveRequest)),
    saved,
    'LIVE_RESTART_SAVE_REPLAY',
  );
  const resolved = await json<{
    items: { assetId: string; available: boolean; downloadUrl?: string }[];
  }>(
    await call('/api/v1/assets/resolve', 'POST', {
      assetIds: [...uploaded.map((entry) => entry.item.assetId), source.assetId],
    }),
  );
  for (const entry of uploaded) {
    const item = resolved.items.find((item) => item.assetId === entry.item.assetId);
    assert(item?.available && item.downloadUrl, 'LIVE_RESTART_RESOLVE');
    assert.equal(
      await readSigned(item.downloadUrl, entry.bytes),
      entry.sha256,
      'LIVE_RESTART_DIGEST',
    );
  }
  const sourceResolved = resolved.items.find((item) => item.assetId === source.assetId);
  assert(sourceResolved?.available && sourceResolved.downloadUrl, 'LIVE_RESTART_SOURCE_RESOLVE');
  assert.equal(
    await readSigned(sourceResolved.downloadUrl, source.original.sizeBytes),
    sourceHash,
    'LIVE_RESTART_SOURCE_DIGEST',
  );
  const finalHistory = await history();
  assert.deepEqual(
    finalHistory.items.map((item) => item.historyId),
    initialHistory.items.map((item) => item.historyId),
    'LIVE_NO_NEW_HISTORY',
  );
  assert(
    !(await history(other.cookie)).items.some((item) => item.historyId === source.historyId),
    'LIVE_OTHER_HISTORY_DENIED',
  );
  assert.equal(
    (
      await call(
        '/api/v1/personal-library/folders/' + folder.folderId,
        'GET',
        undefined,
        other.cookie,
      )
    ).status,
    404,
    'LIVE_OTHER_FOLDER_DENIED',
  );
  const otherSearch = await json<{ items: FileView[] }>(
    await call(
      '/api/v1/personal-library/search?q=' + encodeURIComponent(runId),
      'GET',
      undefined,
      other.cookie,
    ),
  );
  assert.equal(otherSearch.items.length, 0, 'LIVE_OTHER_SEARCH_DENIED');
  const otherAssetIds = [...uploaded.map((entry) => entry.item.assetId), source.assetId];
  const otherAssets = await json<{ items: unknown }>(
    await call('/api/v1/assets/resolve', 'POST', { assetIds: otherAssetIds }, other.cookie),
  );
  assertPersonalFormatResolveDenied(otherAssets.items, otherAssetIds);
  const failedIds = tickets.slice(6).map((entry) => entry.assetId);
  const failedAssets = await json<{ items: unknown }>(
    await call('/api/v1/assets/resolve', 'POST', {
      assetIds: failedIds,
    }),
  );
  assertPersonalFormatResolveDenied(failedAssets.items, failedIds);
  const database = observer;
  const audit = (
    await database.query(
      "SELECT (SELECT count(*)::integer FROM mio_personal_items WHERE id=ANY($1::uuid[]) AND owner_id=$4 AND deleted_at IS NULL) AS saved_files,(SELECT count(*)::integer FROM mio_library_references r JOIN mio_personal_items i ON i.id::text=r.resource_id AND i.owner_id=r.owner_id AND i.asset_id=r.asset_id WHERE r.consumer_kind='personal-library-item' AND r.position_key='source' AND r.resource_id=ANY($5::text[]) AND r.owner_id=$4 AND i.deleted_at IS NULL) AS holds,(SELECT count(*)::integer FROM mio_personal_uploads WHERE asset_id=ANY($2::uuid[]) AND state='completed') AS completed,(SELECT count(*)::integer FROM mio_personal_uploads WHERE asset_id=ANY($3::uuid[]) AND state='failed') AS failed,(SELECT count(*)::integer FROM mio_personal_items WHERE asset_id=ANY($3::uuid[])) AS invalid_files,(SELECT count(*)::integer FROM mio_library_history WHERE asset_id=ANY($2::uuid[])) AS uploaded_history",
      [
        savedIds,
        uploaded.map((entry) => entry.item.assetId),
        tickets.slice(6).map((ticket) => ticket.assetId),
        owner.userId,
        [...savedIds, ...uploaded.map((entry) => entry.item.libraryItemId)],
      ],
    )
  ).rows[0];
  assert.deepEqual(
    audit,
    { saved_files: 3, holds: 9, completed: 6, failed: 2, invalid_files: 0, uploaded_history: 0 },
    'LIVE_DATABASE_FACTS',
  );
  report.audit = audit;
  report.checks = {
    generatedSave: true,
    independentCopies: true,
    replay: true,
    chineseSearch: true,
    fiveExtensions: true,
    exact20MiB: true,
    oneByteAdmissionThenInvalid: true,
    overLimitAndZeroRejected: true,
    malformedContentRejected: true,
    privateOriginals: true,
    crossOwnerDenied: true,
    restartAndReloginDigests: true,
    uploadNoHistory: true,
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
    () => observer?.end(),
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
    report.errorCode = 'LIVE_INTERRUPTED';
    report.ok = false;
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
