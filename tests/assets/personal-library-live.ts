import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, open, readFile, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import sharp from 'sharp';
import { createId, isUuidV4 } from '@mio/foundation/identifiers';
import { utcISOString } from '@mio/foundation/time';
import {
  assertPersonalLibraryLiveCors,
  personalLibraryLiveBrowserOrigin,
  personalLibraryLiveEnvironment,
  personalLibraryLiveTargets,
} from './personal-live-targets.ts';
import {
  authenticateOrCreateRetainedDevOwner,
  createPersistentDevProfileController,
  parseLiveAuthInput,
  preparePersistentDevEnvironment,
} from '../support/local-dev-live.ts';

// Standalone, retained dev data only. Never imported or launched by ordinary regression.
if (process.env.MIO_RUN_PERSONAL_LIBRARY_LIVE !== 'yes')
  throw new Error('PERSONAL_LIBRARY_LIVE_REQUIRES_EXPLICIT_TEST_ENV');

type Ticket = {
  index: number;
  uploadId: string;
  assetId: string;
  uploadUrl: string;
  uploadHeaders: Record<string, string>;
};
type FileView = {
  libraryItemId: string;
  folderId: string | null;
  assetId: string;
  name: string;
  revision: string;
};
let phase = 'environment';
let observer: Pool | undefined;
let runtime: Awaited<ReturnType<typeof createPersistentDevProfileController>> | undefined;
let reportPath: string | undefined;
const report: Record<string, unknown> = {
  startedAt: utcISOString(),
  environment: 'mio_dev',
  ok: false,
  checks: {},
};
const checks = report.checks as Record<string, unknown>;
const save = async () => {
  if (reportPath)
    await writeFile(reportPath, JSON.stringify({ ...report, phase }, null, 2) + '\n', {
      mode: 0o600,
    });
};
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

try {
  // An empty domain list allocates a free port and reads dev settings without migrating yet.
  const dev = await preparePersistentDevEnvironment([]);
  const env = personalLibraryLiveEnvironment(dev.runtimeEnv, dev.host);
  phase = 'targets';
  const { assets, backups: backupTargets } = personalLibraryLiveTargets(
    dev.databaseUrl,
    env.MIO_ASSETS_DATABASE_URL,
    Number(dev.values.MIO_LOCAL_POSTGRES_PORT),
  );
  const browserOrigin = personalLibraryLiveBrowserOrigin(
    dev.values.MIO_AUTH_ALLOWED_ORIGINS,
    process.env.MIO_PERSONAL_LIBRARY_LIVE_ORIGIN,
  );
  report.browserOrigin = browserOrigin;
  assert(
    env.MIO_COS_BUCKET && env.MIO_COS_REGION && env.MIO_COS_SECRET_ID && env.MIO_COS_SECRET_KEY,
    'LIVE_COS_CONFIG_REQUIRED',
  );
  const runId = createId();
  const directory = resolve('.runtime/dev/personal-library-probes', runId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  reportPath = resolve(directory, 'report.json');
  report.runId = runId;
  report.retainedInDatabase = true;
  report.code = {
    commit: spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(),
    dirty: Boolean(spawnSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).stdout.trim()),
    pluginSha256: digest(await readFile('dist/plugin.js')),
    probeSha256: digest(await readFile(new URL(import.meta.url))),
  };
  await save();
  phase = 'database-connect';
  observer = new Pool({
    connectionString: assets.href,
    max: 1,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
  });
  observer.on('error', () => {
    checks.databaseConnectionError = true;
  });
  const identity = (
    await observer.query<{ database: string; version: string }>(
      'SELECT current_database() AS database,version() AS version',
    )
  ).rows[0]!;
  assert.equal(identity.database, assets.pathname.slice(1), 'LIVE_DATABASE_IDENTITY');
  report.database = identity;

  phase = 'backup';
  await save();
  const container = 'mio-dev-postgres-1';
  const inspected = spawnSync(
    'docker',
    ['inspect', '--format', '{{json .NetworkSettings.Ports}}', container],
    { env: dev.host, encoding: 'utf8', timeout: 10000 },
  );
  assert.equal(inspected.status, 0, 'LIVE_BACKUP_CONTAINER');
  const bindings =
    (JSON.parse(inspected.stdout) as Record<string, { HostIp: string; HostPort: string }[]>)[
      '5432/tcp'
    ] ?? [];
  assert(
    bindings.some(
      (binding) =>
        binding.HostIp === '127.0.0.1' && binding.HostPort === dev.values.MIO_LOCAL_POSTGRES_PORT,
    ),
    'LIVE_BACKUP_CONTAINER_TARGET',
  );
  const tool = spawnSync('docker', ['exec', container, 'pg_dump', '--version'], {
    env: dev.host,
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(tool.status, 0, 'LIVE_BACKUP_TOOL');
  assert.equal(
    /\)\s+(\d+)\./.exec(tool.stdout)?.[1],
    /^PostgreSQL (\d+)\./.exec(identity.version)?.[1],
    'LIVE_BACKUP_VERSION',
  );
  report.backupTool = tool.stdout.trim();
  const backups: { database: string; file: string; bytes: number; readable: boolean }[] = [];
  report.backups = backups;
  for (const target of backupTargets) {
    const database = decodeURIComponent(target.pathname.slice(1));
    const backup = resolve(directory, `${database}.before-migration.dump`);
    const output = await open(backup, 'wx', 0o600);
    let dumped: ReturnType<typeof spawnSync>;
    try {
      // Matching server tools; credentials stay in the client environment, never arguments.
      dumped = spawnSync(
        'docker',
        [
          'exec',
          '--env',
          'PGPASSWORD',
          container,
          'pg_dump',
          '--format=custom',
          '--no-owner',
          '--no-acl',
          '--host',
          '127.0.0.1',
          '--port',
          '5432',
          '--username',
          decodeURIComponent(target.username),
          '--dbname',
          database,
        ],
        {
          env: { ...dev.host, PGPASSWORD: decodeURIComponent(target.password) },
          stdio: ['ignore', output.fd, 'pipe'],
          encoding: 'utf8',
          timeout: 45000,
          maxBuffer: 1024 * 1024,
        },
      );
    } finally {
      await output.close();
    }
    if (dumped.status !== 0)
      await writeFile(backup + '.stderr.txt', dumped.stderr ?? '', { mode: 0o600, flag: 'wx' });
    assert.equal(dumped.status, 0, 'LIVE_BACKUP_FAILED');
    assert((await stat(backup)).size > 0, 'LIVE_BACKUP_EMPTY');
    const input = await open(backup, 'r');
    let verified: ReturnType<typeof spawnSync>;
    try {
      verified = spawnSync(
        'docker',
        ['exec', '--interactive', container, 'pg_restore', '--file=/dev/null'],
        {
          env: dev.host,
          stdio: [input.fd, 'ignore', 'pipe'],
          encoding: 'utf8',
          timeout: 30000,
          maxBuffer: 1024 * 1024,
        },
      );
    } finally {
      await input.close();
    }
    assert.equal(verified.status, 0, 'LIVE_BACKUP_UNREADABLE');
    backups.push({ database, file: backup, bytes: (await stat(backup)).size, readable: true });
    await save();
  }

  phase = 'migrations';
  for (const domain of ['auth', 'assets', 'asset-library', 'personal-library']) {
    const migration = spawnSync(
      process.execPath,
      [`scripts/service/migrate-${domain}.ts`, '--apply'],
      { env, encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 },
    );
    assert.equal(
      migration.status,
      0,
      `LIVE_MIGRATION_FAILED_${domain.toUpperCase().replaceAll('-', '_')}`,
    );
    checks[`migration:${domain}`] = true;
    await save();
  }
  // Keep the existing dev profile and every unrelated business executor untouched.
  env.DSH_HOME = resolve(directory, 'dsh');
  env.DSH_AGENTS_HOME = resolve(env.DSH_HOME, 'agents');
  phase = 'profile-start';
  await save();
  const profileLog = resolve(directory, 'profile.log');
  report.profileLog = profileLog;
  runtime = await createPersistentDevProfileController(env, dev.origin, profileLog);
  assert.equal((await stat(profileLog)).mode & 0o777, 0o600, 'LIVE_PROFILE_LOG_PRIVATE');
  await runtime.start();
  phase = 'auth';
  const input = process.argv[2]
    ? await parseLiveAuthInput(process.argv[2])
    : { kind: 'apiKey' as const, apiKey: 'unused' };
  const owner = await authenticateOrCreateRetainedDevOwner(
    runtime.origin,
    input,
    'personal-library',
  );
  report.ownerId = owner.userId;
  await writeFile(
    resolve(directory, 'account.json'),
    JSON.stringify(
      { userId: owner.userId, email: owner.email, password: owner.password },
      null,
      2,
    ) + '\n',
    { mode: 0o600, flag: 'wx' },
  );
  const origin = runtime.origin;
  const call = (path: string, method = 'GET', value?: unknown) =>
    fetch(origin + path, {
      method,
      headers: {
        origin: browserOrigin,
        cookie: owner.cookie,
        ...(value === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
      signal: AbortSignal.timeout(30000),
      redirect: 'error',
    });
  const json = async <T>(response: Response, status = 200) => {
    assert.equal(response.status, status, 'LIVE_HTTP_STATUS');
    return (await response.json()) as T;
  };
  const cosUrl = (value: string) => {
    const url = new URL(value);
    assert.equal(url.protocol, 'https:', 'LIVE_COS_HTTPS');
    assert.equal(
      url.hostname,
      `${env.MIO_COS_BUCKET}.cos.${env.MIO_COS_REGION}.myqcloud.com`,
      'LIVE_COS_HOST',
    );
    return url;
  };
  const bytes = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#24364a' } })
    .png()
    .toBuffer();
  const sourceDigest = digest(bytes);
  phase = 'folder';
  const folder = await json<{ folderId: string }>(
    await call('/api/v1/personal-library/folders', 'POST', {
      requestId: createId(),
      name: `U2验证 ${runId.slice(0, 8)}`,
    }),
  );
  assert(isUuidV4(folder.folderId), 'LIVE_FOLDER_ID');
  report.folderId = folder.folderId;
  await save();
  phase = 'initialize';
  const batch = {
    requestId: createId(),
    folderId: folder.folderId,
    files: [{ filename: `U2验证-${runId}.PNG`, contentType: '', size: bytes.length }],
  };
  const initialized = await json<{ items: Ticket[] }>(
    await call('/api/v1/personal-library/uploads', 'POST', batch),
  );
  const ticket = initialized.items[0]!;
  assert(isUuidV4(ticket.assetId) && ticket.uploadId === ticket.assetId, 'LIVE_UPLOAD_ID');
  cosUrl(ticket.uploadUrl);
  report.assetId = ticket.assetId;
  report.uploadId = ticket.uploadId;
  assert.deepEqual(
    await json(await call('/api/v1/personal-library/uploads', 'POST', batch)),
    initialized,
    'LIVE_INIT_REPLAY',
  );
  assert.equal(
    (await call(`/api/v1/assets/${ticket.assetId}/complete`, 'POST', {})).status,
    409,
    'LIVE_SCOPE_GUARD',
  );
  checks.genericCompleteBlocked = true;
  await save();

  phase = 'cors-preflight';
  const preflight = await fetch(ticket.uploadUrl, {
    method: 'OPTIONS',
    headers: {
      origin: browserOrigin,
      'access-control-request-method': 'PUT',
      'access-control-request-headers': 'content-type,x-cos-acl',
    },
    signal: AbortSignal.timeout(20000),
    redirect: 'error',
  });
  const cors = {
    origin: browserOrigin,
    status: preflight.status,
    allowOrigin: preflight.headers.get('access-control-allow-origin'),
    allowMethods: preflight.headers.get('access-control-allow-methods'),
    allowHeaders: preflight.headers.get('access-control-allow-headers'),
  };
  checks.cors = cors;
  await save();
  assertPersonalLibraryLiveCors(cors);
  phase = 'direct-put';
  const put = await fetch(ticket.uploadUrl, {
    method: 'PUT',
    headers: { ...ticket.uploadHeaders, origin: browserOrigin, 'content-type': 'image/png' },
    body: bytes,
    signal: AbortSignal.timeout(30000),
    redirect: 'error',
  });
  assert(put.ok, 'LIVE_DIRECT_PUT');
  checks.directPut = true;
  phase = 'complete';
  const completed = await json<{ uploadId: string; state: string; item: FileView }>(
    await call(`/api/v1/personal-library/uploads/${ticket.uploadId}/complete`, 'POST', {}),
  );
  assert.equal(completed.state, 'completed', 'LIVE_COMPLETE_STATE');
  assert.equal(completed.item.assetId, ticket.assetId, 'LIVE_COMPLETE_ASSET');
  report.libraryItemId = completed.item.libraryItemId;
  assert.deepEqual(
    await json(
      await call(`/api/v1/personal-library/uploads/${ticket.uploadId}/complete`, 'POST', {}),
    ),
    completed,
    'LIVE_COMPLETE_REPLAY',
  );
  assert.deepEqual(
    await json(await call(`/api/v1/personal-library/uploads/${ticket.uploadId}`, 'DELETE', {})),
    completed,
    'LIVE_COMPLETED_CANCEL',
  );
  checks.completedReplay = true;
  checks.completedCancelPreserved = true;
  await save();
  phase = 'read';
  const verifyLogicalDownload = async (item: FileView, read = false) => {
    const source = { kind: 'personal_library', libraryItemId: item.libraryItemId };
    const value = await json<{
      source: typeof source;
      assetId: string;
      filename: string;
      contentType: string;
      sizeBytes: number;
      sha256: string | null;
      downloadUrl: string;
      expiresAt: string;
    }>(await call('/api/v1/downloads/resolve', 'POST', { source }));
    assert.deepEqual(value.source, source, 'LIVE_DOWNLOAD_LOGICAL_SOURCE');
    assert.equal(value.assetId, ticket.assetId, 'LIVE_DOWNLOAD_ASSET');
    assert.equal(value.sha256, sourceDigest, 'LIVE_DOWNLOAD_PERSISTED_SHA256');
    assert.equal(value.sizeBytes, bytes.length, 'LIVE_DOWNLOAD_SIZE');
    assert.equal(value.contentType, 'image/png', 'LIVE_DOWNLOAD_MIME');
    assert.equal(item.name, batch.files[0]!.filename, 'LIVE_LOGICAL_NAME_PRESERVED');
    assert.equal(value.filename, 'U2验证-' + runId + '.png', 'LIVE_DOWNLOAD_LOGICAL_NAME');
    assert(Number.isFinite(Date.parse(value.expiresAt)), 'LIVE_DOWNLOAD_EXPIRY');
    if (read) {
      const response = await fetch(cosUrl(value.downloadUrl), {
        headers: { origin: browserOrigin },
        signal: AbortSignal.timeout(30000),
        redirect: 'error',
      });
      assert.equal(response.status, 200, 'LIVE_DOWNLOAD_READ');
      assert.equal(
        response.headers.get('access-control-allow-origin'),
        browserOrigin,
        'LIVE_DOWNLOAD_CORS',
      );
      assert.equal(
        response.headers.get('content-type'),
        'image/png',
        'LIVE_DOWNLOAD_RESPONSE_MIME',
      );
      assert(
        response.headers.get('content-disposition')?.startsWith('attachment;'),
        'LIVE_DOWNLOAD_ATTACHMENT',
      );
      assert.equal(
        digest(new Uint8Array(await response.arrayBuffer())),
        sourceDigest,
        'LIVE_DOWNLOAD_CONTENT_SHA256',
      );
    }
  };
  await verifyLogicalDownload(completed.item, true);
  const originalIntegrity = (
    await observer.query(
      'SELECT owner_id,object_key,content_type,size_bytes,sha256,verified_at FROM mio_library_asset_integrity WHERE asset_id=$1',
      [ticket.assetId],
    )
  ).rows;
  assert.equal(originalIntegrity.length, 1, 'LIVE_ONE_INTEGRITY');
  assert.equal(originalIntegrity[0].owner_id, owner.userId, 'LIVE_INTEGRITY_OWNER');
  assert.equal(originalIntegrity[0].sha256, sourceDigest, 'LIVE_INTEGRITY_HASH');
  assert.equal(Number(originalIntegrity[0].size_bytes), bytes.length, 'LIVE_INTEGRITY_SIZE');
  checks.logicalDownloadVerifiedDigest = true;
  const view = await json<{ status: string; size: number; downloadUrl: string }>(
    await call(`/api/v1/assets/${ticket.assetId}`),
  );
  assert.equal(view.status, 'ready', 'LIVE_READY');
  assert.equal(view.size, bytes.length, 'LIVE_SIZE');
  const rawUrl = cosUrl(view.downloadUrl);
  const downloaded = await fetch(rawUrl, { signal: AbortSignal.timeout(30000), redirect: 'error' });
  assert(
    downloaded.ok && digest(new Uint8Array(await downloaded.arrayBuffer())) === sourceDigest,
    'LIVE_RAW_DIGEST',
  );
  const anonymous = new URL(rawUrl);
  anonymous.search = '';
  const privateRead = await fetch(anonymous, {
    signal: AbortSignal.timeout(20000),
    redirect: 'error',
  });
  assert([403, 404].includes(privateRead.status), 'LIVE_RAW_MUST_BE_PRIVATE');
  await privateRead.body?.cancel();
  checks.signedReadDigestMatch = true;
  checks.anonymousDenied = privateRead.status;
  report.source = { bytes: bytes.length, sha256: sourceDigest };
  phase = 'copy-search';
  const request = {
    requestId: createId(),
    items: [{ kind: 'file', libraryItemId: completed.item.libraryItemId, revision: '0' }],
  };
  const copied = await json<{ items: FileView[] }>(
    await call('/api/v1/personal-library/copies', 'POST', request),
  );
  assert(
    copied.items[0]!.libraryItemId !== completed.item.libraryItemId &&
      copied.items[0]!.assetId === ticket.assetId,
    'LIVE_COPY_IDENTITY',
  );
  assert.deepEqual(
    await json(await call('/api/v1/personal-library/copies', 'POST', request)),
    copied,
    'LIVE_COPY_REPLAY',
  );
  report.copiedItemId = copied.items[0]!.libraryItemId;
  await verifyLogicalDownload(copied.items[0]!);
  checks.independentCopySameIntegrity = true;
  const found = await json<{ items: FileView[] }>(
    await call(`/api/v1/personal-library/search?q=${encodeURIComponent(runId)}`),
  );
  assert.deepEqual(
    found.items.map((item) => item.libraryItemId).sort(),
    [completed.item.libraryItemId, copied.items[0]!.libraryItemId].sort(),
    'LIVE_SEARCH_COPIES',
  );
  const resolved = await json<{ items: { assetId: string; available: boolean }[] }>(
    await call('/api/v1/assets/resolve', 'POST', { assetIds: [ticket.assetId] }),
  );
  assert.equal(resolved.items[0]!.available, true, 'LIVE_RESOLVE');
  checks.independentCopyAndSearch = true;
  checks.resolve = true;
  await save();

  phase = 'cancel-upload';
  const second = await json<{ items: Ticket[] }>(
    await call('/api/v1/personal-library/uploads', 'POST', {
      requestId: createId(),
      files: [{ filename: `U2取消-${runId}.png`, size: bytes.length }],
    }),
  );
  const cancelled = second.items[0]!;
  cosUrl(cancelled.uploadUrl);
  report.cancelledAssetId = cancelled.assetId;
  assert.equal(
    (
      await json<{ state: string }>(
        await call(`/api/v1/personal-library/uploads/${cancelled.uploadId}`, 'DELETE', {}),
      )
    ).state,
    'cancelled',
    'LIVE_CANCEL',
  );
  // A ticket can still arrive after cancellation; it must remain temporary and never publish.
  assert(
    (
      await fetch(cancelled.uploadUrl, {
        method: 'PUT',
        headers: { ...cancelled.uploadHeaders, origin: browserOrigin, 'content-type': 'image/png' },
        body: bytes,
        signal: AbortSignal.timeout(30000),
        redirect: 'error',
      })
    ).ok,
    'LIVE_LATE_PUT',
  );
  assert.equal(
    (await call(`/api/v1/personal-library/uploads/${cancelled.uploadId}/complete`, 'POST', {}))
      .status,
    409,
    'LIVE_CANCEL_BLOCKS_COMPLETE',
  );
  checks.cancelledUploadRejected = true;
  phase = 'database-audit';
  const audit = (
    await observer.query(
      `SELECT
    (SELECT count(*)::int FROM mio_personal_items WHERE owner_id=$1 AND asset_id=$2 AND deleted_at IS NULL) AS files,
    (SELECT count(*)::int FROM mio_library_references WHERE owner_id=$1 AND asset_id=$2 AND consumer_kind='personal-library-item' AND position_key='source') AS holds,
    (SELECT count(*)::int FROM mio_library_history WHERE asset_id=ANY($3::uuid[])) AS history,
    (SELECT state FROM mio_personal_uploads WHERE asset_id=$4) AS cancelled_state,
    (SELECT count(*)::int FROM mio_personal_items WHERE asset_id=$4) AS cancelled_files,
    (SELECT count(*)::int FROM mio_library_asset_integrity WHERE asset_id=$2) AS integrity,
    (SELECT count(*)::int FROM mio_library_asset_integrity WHERE asset_id=$4) AS cancelled_integrity`,
      [owner.userId, ticket.assetId, [ticket.assetId, cancelled.assetId], cancelled.assetId],
    )
  ).rows[0];
  assert.deepEqual(
    audit,
    {
      files: 2,
      holds: 2,
      history: 0,
      cancelled_state: 'cancelled',
      cancelled_files: 0,
      integrity: 1,
      cancelled_integrity: 0,
    },
    'LIVE_DATABASE_FACTS',
  );
  report.audit = audit;
  phase = 'restart-and-login';
  await save();
  await runtime.stop();
  await runtime.start();
  const reopened = await authenticateOrCreateRetainedDevOwner(
    origin,
    { kind: 'login', email: owner.email, password: owner.password },
    'personal-library',
  );
  assert.equal(reopened.userId, owner.userId, 'LIVE_REOPEN_OWNER');
  owner.cookie = reopened.cookie;
  const reopenedFiles = await json<{ items: FileView[] }>(
    await call(`/api/v1/personal-library/search?q=${encodeURIComponent(runId)}`),
  );
  assert.deepEqual(
    reopenedFiles.items.map((item) => item.libraryItemId).sort(),
    found.items.map((item) => item.libraryItemId).sort(),
    'LIVE_REOPEN_FILES',
  );
  assert.deepEqual(
    await json(
      await call(`/api/v1/personal-library/uploads/${ticket.uploadId}/complete`, 'POST', {}),
    ),
    completed,
    'LIVE_REOPEN_COMPLETE',
  );
  assert.equal(
    (await call(`/api/v1/personal-library/uploads/${cancelled.uploadId}/complete`, 'POST', {}))
      .status,
    409,
    'LIVE_REOPEN_CANCELLED',
  );
  const reopenedView = await json<{ downloadUrl: string }>(
    await call(`/api/v1/assets/${ticket.assetId}`),
  );
  const reread = await fetch(cosUrl(reopenedView.downloadUrl), {
    signal: AbortSignal.timeout(30000),
    redirect: 'error',
  });
  assert(
    reread.ok && digest(new Uint8Array(await reread.arrayBuffer())) === sourceDigest,
    'LIVE_REOPEN_DIGEST',
  );
  for (const file of reopenedFiles.items)
    await verifyLogicalDownload(file, file.libraryItemId === completed.item.libraryItemId);
  assert.deepEqual(
    (
      await observer.query(
        'SELECT owner_id,object_key,content_type,size_bytes,sha256,verified_at FROM mio_library_asset_integrity WHERE asset_id=$1',
        [ticket.assetId],
      )
    ).rows,
    originalIntegrity,
    'LIVE_RESTART_INTEGRITY_SNAPSHOT',
  );
  checks.restartIntegritySnapshotPreserved = true;
  checks.restartAndReloginPreserved = true;
  report.ok = true;
  phase = 'complete';
} catch (error) {
  report.failedPhase = phase;
  const message = error instanceof Error ? error.message.split('\n')[0]! : '';
  report.error =
    /^[A-Z][A-Z0-9_]{0,100}(?=:|$)/.exec(message)?.[0] ?? 'PERSONAL_LIBRARY_LIVE_FAILED';
  process.exitCode = 1;
} finally {
  try {
    await runtime?.close();
    report.profileStopped = true;
  } catch {
    report.ok = false;
    report.cleanupFailed = true;
    process.exitCode = 1;
  }
  await observer?.end();
  await save();
}
console.log(
  `${report.ok ? 'PERSONAL_LIBRARY_LIVE_OK' : 'PERSONAL_LIBRARY_LIVE_FAILED'} phase=${phase} error=${String(report.error ?? 'none')} report=${reportPath ?? 'unavailable'}`,
);
