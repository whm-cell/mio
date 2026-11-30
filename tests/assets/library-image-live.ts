import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import sharp from 'sharp';
import { createId } from '@mio/foundation/identifiers';
import { epochMs, utcISOString } from '@mio/foundation/time';
import { readLocalEnvironment } from '../../scripts/service/local-environment.ts';
import { readAssetConfig } from '../../src/assets/config.ts';
import { createHistoryStore } from '../../src/asset-library/history.ts';
import { createCosStorage } from '../../src/integrations/cos.ts';
import { readProviderConfig } from '../../src/providers/config.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { createProviderService } from '../../src/providers/service.ts';
import type { ProviderService } from '../../src/providers/service.ts';
import { createGenerationStore } from '../../src/generations/store.ts';
import { createGenerationService } from '../../src/generations/service.ts';
import type { GenerationService } from '../../src/generations/service.ts';
import { discoverModels } from '../../src/integrations/onelink/models.ts';
import {
  libraryImageLiveInvocation,
  libraryImageLiveNeedsPolling,
  assertLibraryImageLiveMembership,
  waitLibraryImageLiveTask,
  assertLibraryImageLiveRoute,
} from './library-image-live-input.ts';
import { personalLibraryLiveTargets } from './personal-live-targets.ts';

// Implementation feedback only; no migrations, route imports or credential writes.
// MIO_RUN_LIBRARY_IMAGE_LIVE=yes node tests/assets/library-image-live.ts <existing-dev-owner> [--scenario vidu-async]
const { ownerId, scenario } = libraryImageLiveInvocation(
  process.argv.slice(2),
  process.env.MIO_RUN_LIBRARY_IMAGE_LIVE,
);
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
let phase = 'environment';
let reportPath: string | undefined;
let observer: Pool | undefined;
let provider: ProviderService | undefined;
let generation: GenerationService | undefined;
let history: Awaited<ReturnType<typeof createHistoryStore>> | undefined;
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
  const dev = await readLocalEnvironment('dev');
  const assets = readAssetConfig(dev.runtime);
  const providers = readProviderConfig(dev.runtime);
  assert(
    assets && providers && dev.runtime.MIO_AUTH_SECRET && dev.runtime.MIO_GENERATIONS_DATA_DIR,
    'LIVE_CONFIG_REQUIRED',
  );
  const port = Number(dev.values.MIO_LOCAL_POSTGRES_PORT);
  personalLibraryLiveTargets(dev.runtime.MIO_AUTH_DATABASE_URL!, assets.databaseURL, port);
  const providerTarget = personalLibraryLiveTargets(
    dev.runtime.MIO_AUTH_DATABASE_URL!,
    providers.databaseURL,
    port,
  );
  assert.equal(providerTarget.assets.pathname, '/mio_dev', 'LIVE_PROVIDER_DATABASE_TARGET');
  const directory = resolve('.runtime/dev/library-image-probes', createId());
  await mkdir(directory, { recursive: true, mode: 0o700 });
  reportPath = resolve(directory, 'report.json');
  const status = spawnSync('git', ['status', '--porcelain'], { encoding: 'utf8' });
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
  assert.equal(status.status, 0, 'LIVE_GIT_STATUS');
  assert.equal(head.status, 0, 'LIVE_GIT_HEAD');
  report.ownerId = ownerId;
  report.scenario = scenario;
  report.code = {
    commit: head.stdout.trim(),
    dirty: status.stdout.length > 0,
    probeSha256: digest(await readFile(import.meta.filename)),
  };
  await save();
  phase = 'preflight';
  observer = new Pool({
    connectionString: assets.databaseURL,
    max: 1,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
    options: '-c default_transaction_read_only=on',
  });
  observer.on('error', () => {
    report.databaseConnectionError = true;
  });
  const pending = await observer.query(
    "SELECT 1 FROM mio_image_executions WHERE phase<>'done' LIMIT 1",
  );
  assert.equal(pending.rowCount, 0, 'LIVE_EXISTING_IMAGE_EXECUTION_PENDING');
  provider = createProviderService(await createProviderStore(providers, true), providers);
  const actor = { userId: ownerId };
  const modelId = scenario === 'vidu-async' ? 'image-vidu-q2' : 'doubao-seedream-4.0';
  phase = 'current-membership';
  await save();
  const account = await provider.snapshotAccount(ownerId);
  const current = await discoverModels(provider.openAccountSnapshot(ownerId, account));
  report.currentCatalog = {
    count: current.length,
    selectedModelPresent: current.some((entry) => entry.id === modelId),
  };
  await save();
  assertLibraryImageLiveMembership(current, modelId);
  const catalog = await provider.catalog(actor, 'image');
  const model = catalog.items.find((item) => item.modelId === modelId);
  assert(model, 'LIVE_EXISTING_MODEL_REQUIRED');
  assertLibraryImageLiveRoute(await provider.snapshotImage(actor, model.modelRef), scenario);
  const objects = createCosStorage(assets);
  history = await createHistoryStore(assets.databaseURL, dev.runtime.MIO_AUTH_SECRET, objects);
  const start = async () => {
    const store = await createGenerationStore(assets.databaseURL);
    try {
      return await createGenerationService(
        store,
        objects,
        { dataDirectory: resolve(dev.runtime.MIO_GENERATIONS_DATA_DIR!) },
        () => provider,
      );
    } catch (error) {
      await store.close();
      throw error;
    }
  };
  // Reuse the durable one-POST interlock across both service lifecycles.
  process.env.MIO_LIVE_IMAGE_AUDIT_DIRECTORY = directory;
  process.env.MIO_LIVE_IMAGE_SCENARIO = scenario;
  process.env.MIO_LIVE_IMAGE_AWAIT_TASK = scenario === 'vidu-async' ? 'yes' : 'no';
  await import('../compute/live-image-audit.ts');
  generation = await start();
  const requestId = createId();
  const parameters = {
    prompt: 'A simple blue square on a white background.',
    ...(scenario === 'vidu-async' ? { async: true, size: '1080p' } : { n: 1, size: '1024x1024' }),
  };
  report.requestId = requestId;
  phase = 'generation';
  await save();
  const admitted = await generation.createImage(actor, requestId, model.modelRef, parameters);
  report.jobId = admitted.jobId;
  await save();
  const deadline = epochMs() + (scenario === 'vidu-async' ? 660000 : 240000);
  if (scenario === 'vidu-async') {
    const database = observer;
    const task = await waitLibraryImageLiveTask(
      async () =>
        (
          await database.query<{
            upstream_task_id: string | null;
            async_deadline: Date | null;
            state: string;
          }>(
            'SELECT upstream_task_id,async_deadline,state FROM mio_image_jobs WHERE id=$1 AND owner_id=$2',
            [admitted.jobId, ownerId],
          )
        ).rows[0]!,
      deadline,
    );
    const temporary = resolve(directory, 'allowed-task.tmp');
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(task));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, resolve(directory, 'allowed-task.json'));
  }
  let image = admitted;
  while (epochMs() < deadline) {
    image = await generation.getImage(actor, admitted.jobId);
    if (!libraryImageLiveNeedsPolling(image.status)) break;
    await delay(500);
  }
  report.generation = image;
  await save();
  assert.equal(image.status, 'completed', 'LIVE_IMAGE_NOT_COMPLETED');
  assert.equal(image.outputs.length, 1, 'LIVE_OUTPUT_COUNT');
  const assetId = image.outputs[0]!.assetId;
  phase = 'history-original';
  const listed = await history.list(ownerId, { mediaType: 'image', limit: 100 });
  const item = listed.items.find((entry) => entry.assetId === assetId);
  assert(item && item.source.sourceName === '图片生成' && item.completedAt, 'LIVE_HISTORY_SOURCE');
  const readOriginal = async (url: string) => {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
    assert.equal(response.status, 200, 'LIVE_SIGNED_ORIGINAL');
    const reader = response.body!.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > 32 * 1024 * 1024) {
        await reader.cancel();
        throw new Error('LIVE_ORIGINAL_SIZE_LIMIT');
      }
      chunks.push(part.value);
    }
    const bytes = Buffer.concat(chunks);
    assert.equal(bytes.length, item.original.sizeBytes, 'LIVE_ORIGINAL_SIZE');
    const metadata = await sharp(bytes).metadata();
    assert(metadata.width && metadata.height, 'LIVE_ORIGINAL_IMAGE');
    return {
      sha256: digest(bytes),
      bytes: bytes.length,
      width: metadata.width,
      height: metadata.height,
    };
  };
  assert(item.original.downloadUrl, 'LIVE_HISTORY_SIGNED_URL');
  const original = await readOriginal(item.original.downloadUrl);
  report.original = original;
  const anonymous = new URL(item.original.downloadUrl);
  anonymous.search = '';
  const denied = await fetch(anonymous, { redirect: 'error', signal: AbortSignal.timeout(10000) });
  await denied.body?.cancel();
  assert.equal(denied.status, 403, 'LIVE_ORIGINAL_MUST_BE_PRIVATE');
  await save();
  phase = 'service-restart';
  await generation.close();
  generation = undefined;
  await history.close();
  history = undefined;
  await provider.close();
  provider = undefined;
  provider = createProviderService(await createProviderStore(providers, true), providers);
  history = await createHistoryStore(assets.databaseURL, dev.runtime.MIO_AUTH_SECRET, objects);
  generation = await start();
  const replayed = await generation.createImage(actor, requestId, model.modelRef, parameters);
  assert.deepEqual(replayed, image, 'LIVE_RESTART_JOB_REPLAY');
  const again = (await history.list(ownerId, { mediaType: 'image', limit: 100 })).items.find(
    (entry) => entry.assetId === assetId,
  );
  assert(
    again &&
      again.historyId === item.historyId &&
      again.revision === item.revision &&
      again.completedAt === item.completedAt,
    'LIVE_RESTART_HISTORY_IDENTITY',
  );
  const resolved = (await history.resolve(ownerId, [assetId])).items[0]!;
  assert(resolved.available, 'LIVE_RESTART_RESOLVE');
  assert.deepEqual(
    await readOriginal(resolved.downloadUrl),
    original,
    'LIVE_RESTART_ORIGINAL_DIGEST',
  );
  const otherOwner = createId();
  assert.equal(
    (await history.resolve(otherOwner, [assetId])).items[0]!.available,
    false,
    'LIVE_OTHER_OWNER_DENIED',
  );
  assert(
    !(await history.list(otherOwner, { mediaType: 'image', limit: 100 })).items.some(
      (entry) => entry.assetId === assetId || entry.historyId === item.historyId,
    ),
    'LIVE_OTHER_HISTORY_DENIED',
  );
  await assert.rejects(generation.getImage({ userId: otherOwner }, image.jobId), {
    code: 'JOB_NOT_FOUND',
  });
  const counts = (
    await observer.query<{ outputs: number; history: number }>(
      "SELECT (SELECT count(*)::integer FROM mio_library_outputs WHERE source_kind='image' AND business_task_id=$1) AS outputs, (SELECT count(*)::integer FROM mio_library_history WHERE asset_id=$2) AS history",
      [image.jobId, assetId],
    )
  ).rows[0]!;
  assert.deepEqual(counts, { outputs: 1, history: 1 }, 'LIVE_REPLAY_NO_DUPLICATES');
  await readFile(resolve(directory, 'supplier-post-allowed.json'));
  assert.equal(
    await stat(resolve(directory, 'supplier-post-repeat-blocked.json')).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      },
    ),
    false,
    'LIVE_REPEAT_POST_ATTEMPTED',
  );
  report.checks = {
    historySource: true,
    privateOriginal: true,
    serviceRestart: true,
    stableHistory: true,
    replayNoDuplicates: true,
    otherOwnerDenied: true,
    originalDigestAfterRestart: true,
  };
  report.historyId = item.historyId;
  report.assetId = assetId;
  report.counts = counts;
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
  const failures: unknown[] = [];
  for (const close of [
    () => generation?.close(),
    () => history?.close(),
    () => provider?.close(),
    () => observer?.end(),
  ]) {
    try {
      await close();
    } catch (error) {
      failures.push(error);
    }
  }
  report.resourcesClosed = failures.length === 0;
  if (failures.length) {
    report.ok = false;
    process.exitCode = 1;
  }
  report.finishedAt = utcISOString();
  await save();
  console.log(
    JSON.stringify({ ok: report.ok, phase, errorCode: report.errorCode, report: reportPath }),
  );
}
