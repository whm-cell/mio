import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { localWorkerEnvironment } from '../../scripts/service/local-compute-environment.ts';
import { readLocalEnvironment } from '../../scripts/service/local-environment.ts';
import type { withLocalTestBroker } from '../support/local-broker-fixture.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { audioSchemaSQL } from '../../src/audio/jobs/schema.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { materialSchemaSQL } from '../../src/materials/schema.ts';
import { listenLoopback } from '../support/http-server.ts';
import { createAssetLibraryHandler } from '../../src/asset-library/http.ts';
import { createAssetLibraryService } from '../../src/asset-library/service.ts';
import { createAssetLibraryStore } from '../../src/asset-library/store.ts';
import { readAssetConfig } from '../../src/assets/config.ts';
import type { AssetConfig } from '../../src/assets/config.ts';
import { createAssetHandler } from '../../src/assets/http.ts';
import { createAssetService } from '../../src/assets/service.ts';
import { createAssetStore } from '../../src/assets/store.ts';
import { checkUploadCanvas } from '../../src/canvas/media-bindings.ts';
import { readAuthConfig } from '../../src/auth/config.ts';
import { startCanvasDerivatives } from '../../src/canvas/derivatives.ts';
import { startCanvasExecutions } from '../../src/canvas/execution-worker.ts';
import { startCanvasMediaExecutions } from '../../src/canvas/media-worker.ts';
import { createCanvasHandler } from '../../src/canvas/http.ts';
import { withCanvasAssetResolution } from '../../src/canvas/resolve.ts';
import { createCanvasService } from '../../src/canvas/service.ts';
import { migrateCanvasSchema } from '../../src/canvas/schema.ts';
import { openCanvasStore } from '../../src/canvas/store.ts';
import { readComputeConfig } from '../../src/compute/config.ts';
import { createMediaHandler } from '../../src/compute/media/http.ts';
import { createMediaService } from '../../src/compute/media/service.ts';
import { createMediaStore } from '../../src/compute/media/store.ts';
import { readGenerationConfig } from '../../src/generations/config.ts';
import { createGenerationService } from '../../src/generations/image/service.ts';
import { createGenerationStore } from '../../src/generations/image/store.ts';
import { createCosStorage } from '../../src/integrations/cos.ts';
import type { ProviderService } from '../../src/providers/service.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { readProviderConfig } from '../../src/providers/config.ts';
import { createAudioMediaClient } from '../../src/audio/media.ts';
import { createAudioJobService } from '../../src/audio/jobs/service.ts';
import { startAudioAssetDelivery } from '../../src/audio/jobs/asset-outbox.ts';
import { startCanvasTextExecutions } from '../../src/canvas/text-worker.ts';
import { callPromptModel } from '../../src/dsh/prompt-caller.ts';
import { createPromptRuntime } from '../../src/prompts/runner.ts';
import { createComputeService } from '../../src/compute/transcode/service.ts';
import { createComputeStore } from '../../src/compute/transcode/store.ts';
import { createVideoGenerationService } from '../../src/generations/video/service.ts';
import { createVideoGenerationHandler } from '../../src/generations/video/http.ts';
import { createVideoExecutor } from '../../src/generations/video/executor.ts';
import { createVideoInputResolver } from '../../src/generations/video/inputs.ts';
import { createVideoCleanup, createVideoMaterializer } from '../../src/generations/video/media.ts';
import { createVideoProtocol } from '../../src/integrations/onelink/video/index.ts';
import { closeSync, fsyncSync, openSync, readFileSync, realpathSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { betterAuth } from 'better-auth';
import { testUtils } from 'better-auth/plugins';
import { Pool } from 'pg';
import type { PoolClient, PoolConfig } from 'pg';
import type { Dispatcher } from 'undici';
import { legacyVideoRouteEntries } from '../../scripts/service/legacy-video-routes.ts';
import { authOptions } from '../../src/auth/config.ts';
import type { AuthConfig } from '../../src/auth/config.ts';
import { createAuthentication } from '../../src/auth/service.ts';
import { ONELINK_ORIGIN } from '../../src/integrations/onelink/models.ts';
import type { ProviderConfig } from '../../src/providers/config.ts';
import { validateRouteImportPayload } from '../../src/providers/onelink/router.ts';
import { ProviderStore } from '../../src/providers/store.ts';

type Candidate = { commit: string; contractRevision: number };

type EvidenceEvent = Readonly<Record<string, string | number | boolean | null>>;

export type RecordEvent = (event: string, values?: EvidenceEvent) => void;

type PublicOperation = 'chat' | 'image.generate' | 'audio.tts';

type ProbeOperation = PublicOperation | 'video.generate';

type PublicRoute = { rawModelId: string; operation: PublicOperation };

type VideoRoute = ReturnType<typeof legacyVideoRouteEntries>[number];

type Summary = { count: number; sha256: string };

const shadowTables = {
  mio_provider_model_routes: 'r.provider_type, r.raw_model_id, r.operation',
  mio_provider_model_route_revisions: 'r.id',
  mio_provider_catalog_models: 'r.provider_type, r.raw_model_id',
  mio_provider_model_verifications: 'r.provider_id, r.raw_model_id, r.operation',
};

const shadowNames = Object.keys(shadowTables);

function openEvidence(taskId: string, retainedCommit?: string) {
  assert.equal(process.env.MIO_RUN_LIVE_CANVAS, 'yes', 'CANVAS_LIVE_OPT_IN_REQUIRED');
  assert.match(taskId, /^canvas-backbone-[a-f0-9]{16}$/);
  const root = realpathSync(process.cwd());
  const taskRoot = resolve(root, '.work', 'tasks', taskId);
  assert.equal(realpathSync(taskRoot), taskRoot, 'CANVAS_LIVE_TASK_PATH');
  const state = JSON.parse(readFileSync(join(taskRoot, 'state.json'), 'utf8')) as {
    stage: string;
    contractRevision: number;
    plan: { id: string };
    checkpoint: { candidate: Candidate } | null;
  };
  assert.equal(state.plan.id, taskId, 'CANVAS_LIVE_TASK_ID');
  assert(state.stage === 'C1_EVIDENCE_PENDING', 'CANVAS_LIVE_STAGE');
  const candidate = state.checkpoint?.candidate;
  assert(
    candidate && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(candidate.commit),
    'CANVAS_LIVE_CANDIDATE',
  );
  assert.equal(candidate.contractRevision, state.contractRevision, 'CANVAS_LIVE_CONTRACT');
  const git = (args: readonly string[]) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  assert.equal(git(['rev-parse', 'HEAD']), candidate.commit, 'CANVAS_LIVE_HEAD');
  assert.equal(git(['status', '--porcelain']), '', 'CANVAS_LIVE_DIRTY');
  const directory = join(taskRoot, 'evidence');
  assert.equal(realpathSync(directory), directory, 'CANVAS_LIVE_EVIDENCE_PATH');
  const name = (commit: string, mode: 'live' | 'reuse') =>
    join(directory, `canvas-${mode}-${commit}-r${candidate.contractRevision}.jsonl`);
  if (retainedCommit)
    assert(
      /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(retainedCommit) &&
        git(['rev-parse', retainedCommit + '^']) === git(['rev-parse', candidate.commit + '^']),
      'CANVAS_LIVE_RETAINED_CANDIDATE',
    );
  const retainedPath = retainedCommit ? name(retainedCommit, 'live') : undefined;
  if (retainedPath)
    assert.equal(realpathSync(retainedPath), retainedPath, 'CANVAS_LIVE_RETAINED_PATH');
  const path = name(candidate.commit, retainedPath ? 'reuse' : 'live');
  const fd = openSync(path, 'wx', 0o600);
  const record: RecordEvent = (event, values = {}) => {
    writeSync(fd, JSON.stringify({ at: new Date().toISOString(), event, ...values }) + '\n');
    fsyncSync(fd);
  };
  record('start', {
    ...candidate,
    environment: 'mio_dev',
    scope: retainedPath ? 'canvas-http-and-retained-assets' : 'canvas-http-and-real-provider',
    retainedCommit: retainedCommit ?? null,
  });
  return { candidate, path, retainedPath, record, close: () => closeSync(fd) };
}

async function probeIdentity(readOnly: Pool) {
  const result = await readOnly.query<{ owner_id: string; provider_id: string }>(
    `SELECT DISTINCT c.owner_id, c.id AS provider_id
       FROM public.mio_provider_model_verifications v
       JOIN public.mio_provider_configs c ON c.id=v.provider_id
       JOIN public.mio_provider_model_routes r ON r.provider_type=c.provider_type AND r.raw_model_id=v.raw_model_id
         AND r.operation=v.operation AND r.enabled AND r.driver=v.driver AND r.declaration_version=v.declaration_version
       JOIN public."user" u ON u.id=c.owner_id
      WHERE v.operation='chat' AND v.verification_evidence ~ $1
        AND v.verification_status='verified'
        AND v.tested_tuple->>'credentialVersion'=c.credential_version::text
        AND v.tested_tuple->>'adaptationVersion'=r.declaration_version::text
        AND v.tested_tuple->>'operation'=v.operation AND v.tested_tuple->>'profile'=v.driver
        AND c.enabled AND c.credential_auth_state <> 'rejected'
        AND NOT COALESCE(u.disabled, false) AND u."deletedAt" IS NULL
      LIMIT 2`,
    ['^prompt-live:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$'],
  );
  assert.equal(result.rows.length, 1, 'CANVAS_LIVE_PROBE_OWNER_UNAVAILABLE');
  return { userId: result.rows[0]!.owner_id, providerId: result.rows[0]!.provider_id };
}

async function openProbeSession(config: AuthConfig, ownerId: string) {
  const pool = new Pool({ connectionString: config.databaseURL, max: 1 });
  const auth = await createAuthentication(config).catch(async (error: unknown) => {
    await pool.end();
    throw error;
  });
  let revoke: (() => Promise<void>) | undefined;
  try {
    const options = authOptions(config, pool);
    const signing = betterAuth({
      ...options,
      session: { ...options.session, expiresIn: 1200 },
      plugins: [...(options.plugins ?? []), testUtils()],
    });
    const context = await signing.$context;
    const login = await context.test.login({ userId: ownerId });
    revoke = () => context.internalAdapter.deleteSession(login.session.token);
    const actor = await auth.identity(login.headers);
    assert(actor?.userId === ownerId, 'CANVAS_LIVE_SESSION_IDENTITY');
    return {
      identity: auth.identity,
      headers: login.headers,
      close: async () => {
        const cleanup = await Promise.allSettled([revoke!(), auth.close()]);
        await pool.end();
        assert(
          cleanup.every(({ status }) => status === 'fulfilled'),
          'CANVAS_LIVE_SESSION_CLEANUP',
        );
      },
    };
  } catch (error) {
    await Promise.allSettled([revoke?.(), auth.close()]);
    await pool.end();
    throw error;
  }
}

export async function publicProviderSummary(readOnly: Pool) {
  const result: Record<string, Summary> = {};
  for (const [table, orderBy] of Object.entries(shadowTables)) {
    const { rows } = await readOnly.query<Summary>(
      `SELECT count(*)::int AS count,
          encode(sha256(convert_to(COALESCE(jsonb_agg(to_jsonb(r) ORDER BY ${orderBy})::text,
            '[]'), 'UTF8')), 'hex') AS sha256
         FROM public.${table} r`,
    );
    result[table] = rows[0]!;
  }
  const { rows } = await readOnly.query<{ total: number; enabled: number }>(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE enabled)::int AS enabled
       FROM public.mio_provider_model_routes WHERE operation='video.generate'`,
  );
  return { tables: result, video: rows[0]! };
}

async function assertTemporaryTables(connection: Pick<PoolClient, 'query'>) {
  const { rows } = await connection.query<{ matched: number }>(
    `SELECT count(*)::int AS matched
       FROM unnest($1::text[]) AS named(relation)
       JOIN pg_class c ON c.oid=to_regclass(named.relation)
      WHERE c.relnamespace=pg_my_temp_schema() AND c.relpersistence='t'`,
    [shadowNames],
  );
  assert.equal(rows[0]!.matched, shadowNames.length, 'CANVAS_LIVE_PROBE_TABLE_BINDING');
}

export async function openProbeProvider(
  config: ProviderConfig,
  publicRoutes: readonly PublicRoute[],
  videoRoute: VideoRoute | undefined,
  businessSchema?: string,
) {
  const stop = new AbortController();
  let firstConnection = true;
  const options: PoolConfig & {
    verify: (client: PoolClient, done: (error?: Error) => void) => void;
  } = {
    connectionString: config.databaseURL,
    max: 1,
    idleTimeoutMillis: 0,
    maxLifetimeSeconds: 0,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    query_timeout: 8000,
    verify(_client, done) {
      if (firstConnection) {
        firstConnection = false;
        done();
      } else {
        const error = new Error('CANVAS_LIVE_PROVIDER_SESSION_LOST');
        stop.abort(error);
        done(error);
      }
    },
  };
  const pool = new Pool(options);
  pool.on('error', () => stop.abort(new Error('CANVAS_LIVE_PROVIDER_SESSION_LOST')));
  const store = new ProviderStore(pool, config);
  try {
    const client = await pool.connect();
    try {
      for (const table of shadowNames)
        await client.query(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING ALL)`);
      await client.query(`CREATE TRIGGER mio_closed_account_write BEFORE INSERT OR UPDATE
        ON pg_temp.mio_provider_model_verifications FOR EACH ROW EXECUTE FUNCTION
        public.mio_guard_closed_account('mio_provider_configs', 'owner_id', 'provider_id')`);
      const copied = await client.query(
        `INSERT INTO pg_temp.mio_provider_model_routes
           SELECT r.* FROM public.mio_provider_model_routes r
           JOIN jsonb_to_recordset($1::jsonb) AS route("rawModelId" text, operation text)
             ON r.raw_model_id=route."rawModelId" AND r.operation=route.operation
          WHERE r.provider_type='onelink' AND r.enabled`,
        [JSON.stringify(publicRoutes)],
      );
      assert.equal(copied.rowCount, publicRoutes.length, 'CANVAS_LIVE_PROJECTED_ROUTES');
      await client.query(
        `INSERT INTO pg_temp.mio_provider_catalog_models SELECT p.*
           FROM public.mio_provider_catalog_models p
          WHERE p.provider_type='onelink' AND p.raw_model_id=ANY($1)`,
        [
          [
            ...new Set([
              ...publicRoutes.map((route) => route.rawModelId),
              ...(videoRoute ? [videoRoute.rawModelId] : []),
            ]),
          ],
        ],
      );
      await client.query('SET search_path TO pg_temp');
      await assertTemporaryTables(client);
    } finally {
      client.release();
    }
    if (videoRoute) {
      const imported = await store.importRouteEntries(validateRouteImportPayload([videoRoute]));
      assert.equal(imported.inserted, 1, 'CANVAS_LIVE_PRIVATE_VIDEO_ROUTE');
      assert.equal(imported.revisions.length, 1, 'CANVAS_LIVE_PRIVATE_VIDEO_REVISION');
    }
    if (businessSchema) {
      assert(/^mio_canvas_live_[a-f0-9]{32}$/.test(businessSchema), 'CANVAS_LIVE_BUSINESS_SCHEMA');
      await pool.query('SET search_path TO pg_temp, ' + businessSchema + ', public');
      await assertBusinessTables(pool, businessSchema, audioTables);
    } else {
      await pool.query('SET search_path TO pg_temp, public');
    }
    await assertTemporaryTables(pool);
    return { store, pool, signal: stop.signal };
  } catch (error) {
    await store.close();
    throw error;
  }
}

export function auditSupplier(
  transport: Dispatcher,
  routes: ReadonlyMap<string, ProbeOperation>,
  record: RecordEvent,
  signal: AbortSignal,
) {
  const dispatched = new Set<ProbeOperation>();
  const counts = { attempts: 0, postsAllowed: 0, blocked: 0, queries: 0 };
  const dispatcher = transport.compose((dispatch) => (options, handler) => {
    if (String(options.origin) !== ONELINK_ORIGIN) return dispatch(options, handler);
    signal.throwIfAborted();
    if (options.method === 'GET') {
      counts.queries++;
      record('supplier-query', { ordinal: counts.queries });
      return dispatch(options, handler);
    }
    counts.attempts++;
    const operation = options.method === 'POST' ? routes.get(options.path) : undefined;
    if (!operation || dispatched.has(operation)) {
      counts.blocked++;
      record('supplier-blocked', { operation: operation ?? null, ordinal: counts.attempts });
      throw new Error('CANVAS_LIVE_SUPPLIER_DISPATCH_DENIED');
    }
    record('supplier-intent', { operation, ordinal: counts.attempts });
    dispatched.add(operation);
    counts.postsAllowed++;
    return dispatch(options, handler);
  });
  return { dispatcher, counts: () => ({ ...counts }) };
}

export type Close = () => Promise<unknown>;

type ProbeSession = Awaited<ReturnType<typeof openProbeSession>>;

export async function drainResources(close: readonly Close[]) {
  let error: unknown;
  for (const action of [...close].reverse()) {
    try {
      await action();
    } catch (failed) {
      error ??= failed;
    }
  }
  if (error) throw error;
}

export async function prepareCanvasLive(taskId: string, retainedCommit?: string) {
  // All environment reads, local migrations, evidence creation and run allocations follow the gate.
  const evidence = openEvidence(taskId, retainedCommit);
  try {
    const dev = await readLocalEnvironment('dev');
    const config = readAssetConfig(dev.runtime);
    assert(config, 'CANVAS_LIVE_ASSET_CONFIG');
    evidence.record('prepared', { localDev: true });
    return { dev, evidence, config };
  } catch (error) {
    evidence.record('prepared', { localDev: false });
    evidence.close();
    throw error;
  }
}

export async function startProbeWorker(
  dev: Awaited<ReturnType<typeof readLocalEnvironment>>,
  runDirectory: string,
  broker: ProbeBroker,
  instanceId: string,
  record: RecordEvent,
) {
  const env = {
    ...localWorkerEnvironment('dev', dev.values, dev.host),
    MIO_COMPUTE_DIRECTORY: join(runDirectory, 'worker'),
    RABBITMQ_URL: broker.workerBrokerUrl,
    MIO_COMPUTE_BROKER_USER: broker.userB,
    MIO_COMPUTE_EXPECTED_COMMAND_USER: broker.userA,
    MIO_COMPUTE_INSTANCE_ID: instanceId,
    MIO_COMPUTE_WORKER_INSTANCE_IDS: instanceId,
  };
  const entry = resolve('compute/dist/main.js');
  execFileSync(process.execPath, [entry, 'init'], {
    env,
    timeout: 30_000,
    stdio: 'ignore',
  });
  const child = spawn(process.execPath, [entry, 'start'], { env, stdio: 'ignore' });
  const exit = new Promise<boolean>((settle) => {
    child.once('error', () => settle(false));
    child.once('exit', (code) => settle(code === 0));
  });
  await once(child, 'spawn');
  record('worker', { started: true });
  return async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const settled = await Promise.race([exit, delay(10_000, null, { ref: false })]);
    if (settled === null) {
      child.kill('SIGKILL');
      await Promise.race([exit, delay(5000, null, { ref: false })]);
      record('worker', { stopped: false });
      throw new Error('CANVAS_LIVE_WORKER_STOP_TIMEOUT');
    }
    record('worker', { stopped: settled });
    assert(settled, 'CANVAS_LIVE_WORKER_EXIT');
  };
}

export async function openStableCanvasServices(
  env: NodeJS.ProcessEnv,
  provider: ProviderService | undefined,
  config: AssetConfig,
  runDirectory: string,
  materialOriginalKey?: string,
) {
  const cos = createCosStorage(config);
  const objects: typeof cos = {
    ...cos,
    delete(key, signal) {
      assert(key !== materialOriginalKey, 'CANVAS_LIVE_MATERIAL_ORIGINAL_READONLY');
      return cos.delete(key, signal);
    },
    copy(source, destination, etag, acl, options) {
      assert(destination !== materialOriginalKey, 'CANVAS_LIVE_MATERIAL_ORIGINAL_READONLY');
      return cos.copy(source, destination, etag, acl, options);
    },
  };
  const compute = readComputeConfig(env);
  const close: Close[] = [];
  try {
    const assetStore = await createAssetStore(
      config.databaseURL,
      Boolean(compute),
      checkUploadCanvas,
    );
    close.push(() => assetStore.close());
    const assets = createAssetService(assetStore, objects);
    close[close.length - 1] = () => assets.close();
    const libraryStore = await createAssetLibraryStore(config.databaseURL, Boolean(compute));
    close.push(() => libraryStore.close());
    const library = createAssetLibraryService(libraryStore, objects, Boolean(compute));
    close[close.length - 1] = () => library.close();
    const store = await openCanvasStore(config.databaseURL, Boolean(compute));
    assert(store, 'CANVAS_LIVE_STORE');
    close.push(() => store.close());
    let media: ReturnType<typeof createMediaService> | undefined;
    if (compute) {
      const mediaStore = await createMediaStore(config.databaseURL);
      close.push(() => mediaStore.close());
      const opened = (media = createMediaService(mediaStore, objects, compute));
      close[close.length - 1] = () => opened.close();
      const derivatives = startCanvasDerivatives(store, opened);
      close.push(() => derivatives.close());
    }
    let images: Awaited<ReturnType<typeof createGenerationService>> | undefined;
    let textPorts: Parameters<typeof startCanvasTextExecutions>[1] | undefined;
    let text: ReturnType<typeof startCanvasTextExecutions> | undefined;
    let video: ReturnType<typeof createVideoGenerationService> | undefined;
    let audio: ReturnType<typeof createAudioJobService> | undefined;
    if (provider) {
      const generation = readGenerationConfig({
        ...env,
        MIO_GENERATIONS_DATA_DIR: join(runDirectory, 'generations'),
        MIO_VIDEO_GENERATIONS_ENABLED: 'true',
      });
      assert(generation, 'CANVAS_LIVE_GENERATIONS_CONFIG');
      const generationStore = await createGenerationStore(config.databaseURL);
      close.push(() => generationStore.close());
      const openedImages = (images = await createGenerationService(
        generationStore,
        objects,
        generation,
        () => provider,
      ));
      close[close.length - 1] = () => openedImages.close();
      const prompt = createPromptRuntime({
        callModel: callPromptModel,
        recordVerification: (ownerId, snapshot, evidence) =>
          provider.recordVerification({ userId: ownerId }, snapshot, evidence),
      });
      close.push(() => prompt.close());
      textPorts = { runtime: prompt, provider };
      const textWorker = (text = startCanvasTextExecutions(store, textPorts));
      close.push(() => textWorker.close());
      if (compute) {
        const probeStore = await createComputeStore(config.databaseURL);
        close.push(() => probeStore.close());
        const probe = createComputeService(probeStore, objects, compute);
        close[close.length - 1] = () => probe.close();
        const input = createVideoInputResolver(assetStore, objects);
        const videoStore = generationStore.videoStore();
        const executor = await createVideoExecutor(
          videoStore,
          () => provider,
          await createVideoMaterializer(objects, generation.dataDirectory, probe.probeVideo),
          {
            protocol: createVideoProtocol,
            cleanup: createVideoCleanup(objects, generation.dataDirectory),
            references: (row, signal) =>
              input.resolve(
                row.owner_id,
                row.command.inputSnapshot,
                signal,
                row.command.inputObjects,
              ),
          },
          generation.dataDirectory,
        );
        close.push(() => executor.close());
        const admitted = (video = createVideoGenerationService(
          videoStore,
          () => provider,
          executor,
          input.inspect,
        ));
        close.push(() => admitted.close());
        const delivery = startAudioAssetDelivery(
          provider.audioStore.assetOutbox,
          (eventId, event) => assetStore.applyAudioAssetEvent(eventId, event),
        );
        close.push(() => delivery.close());
        const client = createAudioMediaClient(compute);
        close.push(() => client.close());
        const jobs = (audio = createAudioJobService(
          provider.audioStore,
          provider,
          objects,
          client,
          assetStore,
        ));
        close[close.length - 1] = () => jobs.close();
      }
    }
    const mediaPorts = {
      ...(video ? { video } : {}),
      ...(audio ? { audio } : {}),
      ...(media ? { media } : {}),
    };
    const mediaExecutions = startCanvasMediaExecutions(store, mediaPorts);
    close.push(() => mediaExecutions.close());
    const imageExecutions = images && startCanvasExecutions(store, images);
    if (imageExecutions) close.push(() => imageExecutions.close());
    return {
      assets,
      library: withCanvasAssetResolution(library, store, objects),
      canvas: createCanvasService(
        store,
        () => Boolean(images),
        () => {
          imageExecutions?.wake();
          text?.wake();
          mediaExecutions.wake();
        },
        objects,
        () => textPorts,
        (id) => text?.cancelLocal(id),
        () => mediaPorts,
      ),
      media,
      video,
      close: () => drainResources(close),
    };
  } catch (error) {
    await drainResources(close);
    throw error;
  }
}

export async function serveStableCanvas(
  env: NodeJS.ProcessEnv,
  ownerId: string,
  services: Awaited<ReturnType<typeof openStableCanvasServices>>,
  record: RecordEvent,
) {
  let requestHandler: ((request: IncomingMessage, response: ServerResponse) => void) | undefined;
  const server = createServer((request, response) => {
    if (requestHandler) requestHandler(request, response);
    else response.writeHead(503).end();
  });
  const closeServer = () =>
    new Promise<void>((done, fail) => server.close((error) => (error ? fail(error) : done())));
  const { port } = await listenLoopback(server);
  const origin = `http://127.0.0.1:${port}`;
  let session: ProbeSession | undefined;
  try {
    const config = readAuthConfig({
      ...env,
      MIO_AUTH_BASE_URL: origin,
      MIO_AUTH_ALLOWED_ORIGINS: '[]',
    });
    assert(config, 'CANVAS_LIVE_AUTH_CONFIG');
    session = await openProbeSession(config, ownerId);
    const { identity, headers } = session;
    const canvas = createCanvasHandler(services.canvas, identity, config.origins);
    const library = createAssetLibraryHandler(services.library, identity, config.origins);
    const assets = createAssetHandler(services.assets, identity, config.origins);
    const media = services.media && createMediaHandler(services.media, identity, config.origins);
    const video =
      services.video && createVideoGenerationHandler(services.video, identity, config.origins);
    requestHandler = (request, response) => {
      const path = new URL(request.url ?? '/', origin).pathname;
      const handler =
        path === '/api/v1/assets/resolve' || path.startsWith('/api/v1/asset-history')
          ? library
          : path.startsWith('/api/v1/assets/')
            ? assets
            : media && path.startsWith('/api/v1/compute/media')
              ? media
              : video && path.startsWith('/api/v1/compute/video-capabilities/')
                ? video
                : canvas;
      void handler(request, response).catch(() => response.destroy());
    };
    const sendRequest = async <T>(
      label: string,
      path: string,
      expectedStatus: number,
      method = 'GET',
      body?: unknown,
      retryInterrupted = false,
      editor?: string,
    ) => {
      const send = async () => {
        const response = await fetch(origin + path, {
          method,
          headers: {
            origin,
            cookie: headers.get('cookie')!,
            ...(editor === undefined ? {} : { 'X-Canvas-Editor': editor }),
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          cache: 'no-store',
          redirect: 'error',
          signal: AbortSignal.timeout(20_000),
        });
        const data = (await response.json()) as T & { error?: { code?: string } };
        if (retryInterrupted && method === 'GET' && [502, 503, 504].includes(response.status))
          throw new Error('CANVAS_LIVE_TRANSIENT_GET');
        return { response, data };
      };
      const { response, data } = await send().catch(async (error: unknown) => {
        if (!retryInterrupted) throw error;
        record('http-reread', { label, sameRequestIdentity: true });
        await delay(300);
        return send();
      });
      const err = data.error?.code;
      record('http', {
        label,
        status: response.status,
        responseRequestId: /^[a-f0-9-]{36}$/.test(response.headers.get('x-request-id') ?? '')
          ? response.headers.get('x-request-id')
          : null,
        errorCode: err && /^[A-Z_]{1,96}$/.test(err) ? err : null,
      });
      assert(response.status === expectedStatus, 'CANVAS_LIVE_HTTP_STATUS');
      return data;
    };
    // Probes can spend minutes polling an accepted execution. Hold a lease only during a write.
    const editor = randomUUID();
    const request = async <T>(...args: Parameters<typeof sendRequest<T>>) => {
      const [label, path, expectedStatus, method, body, retryInterrupted] = args;
      const target = /^(\/api\/v1\/canvases\/[^/?]+)(?:\/(nodes|executions)(?:\/.*)?)?$/.exec(path);
      const savesDocument =
        method === 'PATCH' && typeof body === 'object' && body !== null && 'document' in body;
      if (!target || !(target[2] ? method === 'POST' || method === 'PUT' : savesDocument))
        return sendRequest<T>(...args);
      const lease = async (action: 'acquire' | 'release') => {
        const result = await sendRequest<{ granted: boolean }>(
          'canvas-' + action,
          target[1] + '/edit-lease',
          200,
          'POST',
          { action, token: editor },
        );
        assert.equal(result.granted, action === 'acquire', 'CANVAS_LIVE_LEASE');
      };
      await lease('acquire');
      try {
        return await sendRequest<T>(
          label,
          path,
          expectedStatus,
          method,
          body,
          retryInterrupted,
          editor,
        );
      } finally {
        await lease('release');
      }
    };
    const playlist = async (path: string) => {
      const url = new URL(path, origin);
      assert(
        url.origin === origin &&
          /^\/api\/v1\/compute\/media\/[a-f0-9-]+\/hls(?:\/[a-f0-9-]+)?$/.test(url.pathname),
        'CANVAS_LIVE_HLS_PATH',
      );
      const response = await fetch(url, {
        headers: { origin, cookie: headers.get('cookie')! },
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });
      record('hls-playlist', { status: response.status });
      assert(response.status === 200, 'CANVAS_LIVE_HLS_RESPONSE');
      const body = await response.text();
      assert(body.startsWith('#EXTM3U') && body.length < 400_000, 'CANVAS_LIVE_HLS_PLAYLIST');
      return body;
    };
    return {
      request,
      playlist,
      origin,
      close: () => drainResources([() => session!.close(), closeServer]),
    };
  } catch (error) {
    await drainResources([async () => session?.close(), closeServer]);
    throw error;
  }
}

export async function openTextProbeHome(runDirectory: string) {
  const home = join(runDirectory, 'dsh-text');
  await mkdir(home, { mode: 0o700 });
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  return {
    home,
    close() {
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
    },
  };
}

export function readOnlyDatabase(connectionString: string) {
  const url = new URL(connectionString);
  assert(
    url.protocol === 'postgresql:' && url.hostname === '127.0.0.1',
    'CANVAS_LIVE_LOCAL_DATABASE',
  );
  url.searchParams.set(
    'options',
    (url.searchParams.get('options') ?? '') +
      ' -c default_transaction_read_only=on -c statement_timeout=5000 -c timezone=UTC',
  );
  return new Pool({
    connectionString: url.toString(),
    max: 2,
    connectionTimeoutMillis: 5000,
    query_timeout: 8000,
  });
}

export async function probeInputs(env: NodeJS.ProcessEnv, database: Pool) {
  const config = readProviderConfig(env);
  assert(config, 'CANVAS_LIVE_PROVIDER_CONFIG');
  assert(config.databaseURL === env.MIO_AUTH_DATABASE_URL, 'CANVAS_LIVE_PROBE_AUTH_DATABASE');
  const owner = await probeIdentity(database);
  const provider = createProviderService(new ProviderStore(database, config), config);
  const actor = { userId: owner.userId, sessionId: 'canvas-live-route-read' };
  const [chat, images, audio, voices] = await Promise.all([
    provider.selectChat(actor),
    provider.listImageModels(actor),
    provider.listAudioModels(actor, 'tts'),
    provider.voices.list(owner.userId, new URLSearchParams({ source: 'system', limit: '20' })),
  ]);
  const image = images.find((model) => !model.requiresAsync) ?? images[0];
  const speech = audio.find((model) => model.parameters.formats.includes('mp3'));
  const voice = voices.items.find(
    (item) =>
      item.generationAvailable &&
      (!item.registrationModelRef || item.registrationModelRef === speech?.modelRef),
  );
  assert(image && speech && voice, 'CANVAS_LIVE_CURRENT_MODELS');
  const selected = [
    { rawModelId: chat.modelId, operation: 'chat' },
    { rawModelId: image.modelId, operation: 'image.generate' },
    { rawModelId: speech.modelId, operation: 'audio.tts' },
  ] as const;
  const { rows: publicRows } = await database.query<{
    rawModelId: string;
    operation: PublicOperation;
    submit_path: string;
  }>(
    `SELECT r.raw_model_id AS "rawModelId",r.operation,r.submit_path
       FROM public.mio_provider_model_routes r
       JOIN jsonb_to_recordset($1::jsonb) AS s("rawModelId" text, operation text)
         ON s."rawModelId"=r.raw_model_id COLLATE "C" AND s.operation=r.operation
       WHERE r.provider_type='onelink' AND r.enabled`,
    [JSON.stringify(selected)],
  );
  assert(publicRows.length === selected.length, 'CANVAS_LIVE_PUBLIC_ROUTE_PROJECTION');
  const { rows: membership } = await database.query<{ raw_model_id: string; model_key: string }>(
    `SELECT m.raw_model_id,m.model_key
       FROM public.mio_provider_models m JOIN public.mio_provider_configs c ON c.id=m.provider_id
       LEFT JOIN public.mio_provider_catalog_models cat
         ON cat.raw_model_id=m.raw_model_id AND cat.provider_type=c.provider_type
       LEFT JOIN public.mio_provider_model_preferences pref
         ON pref.raw_model_id=m.raw_model_id AND pref.provider_id=c.id AND pref.usage='video'
      WHERE m.provider_id=$1 AND m.membership_state='current' AND m.unavailable_reason IS NULL
        AND m.credential_version=c.credential_version AND m.catalog_version=c.catalog_version
        AND COALESCE(cat.user_visible,true) AND COALESCE(pref.enabled,true)`,
    [owner.providerId],
  );
  const declared = legacyVideoRouteEntries(
    membership.map(({ raw_model_id }) => raw_model_id),
  ).filter(
    (route) =>
      route.driver === 'volcengine-ark-videos' &&
      /^doubao-seedance[-.]/.test(route.rawModelId) &&
      route.paramSpec.supportedModes.includes('full') &&
      route.paramSpec.parameters?.resolutions.includes('480p') &&
      route.paramSpec.parameters?.durations.includes(4) &&
      (route.paramSpec.parameters?.maxAudios ?? 0) > 0,
  );
  const videoRoute = declared.find((route) => route.rawModelId.includes('fast')) ?? declared[0];
  const videoMember = membership.find(
    ({ raw_model_id }) => raw_model_id === videoRoute?.rawModelId,
  );
  const routes = new Map<string, ProbeOperation>(
    publicRows.map((route) => [
      route.operation === 'chat' && chat.protocol === 'anthropic-messages'
        ? route.submit_path + '?beta=true'
        : route.submit_path,
      route.operation,
    ]),
  );
  if (videoRoute) routes.set(videoRoute.submitPath, 'video.generate');
  assert(
    routes.size === publicRows.length + Number(Boolean(videoRoute)),
    'CANVAS_LIVE_POST_ROUTES',
  );
  return {
    config,
    owner,
    chat,
    image,
    speech,
    voice,
    publicRows,
    videoRoute,
    routes,
    videoModelRef: videoMember ? 'onelink:model:' + videoMember.model_key : undefined,
  };
}

export async function preflight() {
  const dev = await readLocalEnvironment('dev');
  const config = readProviderConfig(dev.runtime);
  assert(config, 'CANVAS_LIVE_PROVIDER_CONFIG');
  const readOnly = readOnlyDatabase(config.databaseURL);
  try {
    const before = await publicProviderSummary(readOnly);
    const inputs = await probeInputs(dev.runtime, readOnly);
    const projected = await openProbeProvider(inputs.config, inputs.publicRows, inputs.videoRoute);
    try {
      const provider = createProviderService(projected.store, inputs.config, undefined, true);
      await provider.selectChat({
        userId: inputs.owner.userId,
        sessionId: 'canvas-live-preflight',
      });
      if (inputs.videoModelRef) {
        const capabilities = await provider.videoCapabilities(inputs.owner, inputs.videoModelRef);
        assert(capabilities.available, 'CANVAS_LIVE_VIDEO_ROUTE_NOT_READY');
      }
      const original = await projected.pool.connect();
      original.release(new Error('CANVAS_LIVE_PREFLIGHT_SESSION_LOSS'));
      try {
        const replacement = await projected.pool.connect();
        replacement.release();
      } catch (error) {
        assert(
          error instanceof Error && error.message === 'CANVAS_LIVE_PROVIDER_SESSION_LOST',
          'CANVAS_LIVE_PREFLIGHT_ERROR',
        );
      }
      assert(projected.signal.aborted, 'CANVAS_LIVE_RESUPPLY_CONNECTION');
    } finally {
      await projected.store.close();
    }
    assert.deepEqual(
      await publicProviderSummary(readOnly),
      before,
      'CANVAS_LIVE_PUBLIC_PROVIDER_CHANGED',
    );
    console.log(
      JSON.stringify({
        status: 'preflight-pass',
        providerPosts: 0,
        projectedPublicRoutes: inputs.publicRows.length,
        privateVideoRoute: Boolean(inputs.videoRoute),
        publicVideoRoutes: before.video.total,
        replacementRejected: true,
      }),
    );
  } finally {
    await readOnly.end();
  }
}

export type ProbeApi = Awaited<ReturnType<typeof serveStableCanvas>>;

export type ProbeInputs = Awaited<ReturnType<typeof probeInputs>>;

export function failureCode(error: unknown) {
  return error instanceof Error && /^CANVAS_LIVE_[A-Z0-9_]+$/.test(error.message)
    ? error.message
    : 'CANVAS_LIVE_OPERATION_ERROR';
}

type ProbeBroker = Parameters<Parameters<typeof withLocalTestBroker>[0]>[0];

const businessTables = [
  'mio_assets',
  'mio_asset_history',
  'mio_asset_holders',
  'mio_canvas_executions',
  'mio_image_jobs',
  'mio_image_executions',
  'mio_video_jobs',
  'mio_video_executions',
  'mio_compute_jobs',
  'mio_media_jobs',
  'mio_media_outbox',
  'mio_materials',
] as const;

const audioTables = [
  'mio_audio_jobs',
  'mio_audio_records',
  'mio_audio_asset_outbox',
  'mio_audio_creation_outbox',
] as const;

export async function assertBusinessTables(
  connection: Pick<Pool, 'query'>,
  schema: string,
  tables: readonly string[] = businessTables,
) {
  const { rows } = await connection.query<{ matched: number }>(
    `SELECT count(*)::int AS matched FROM unnest($1::text[]) AS expected(relation)
       JOIN pg_class c ON c.oid=to_regclass(expected.relation)
       JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname=$2 AND c.relpersistence='p'`,
    [tables, schema],
  );
  assert(rows[0]?.matched === tables.length, 'CANVAS_LIVE_BUSINESS_TABLE_SCOPE');
}

async function createProbeSchema(
  dev: Awaited<ReturnType<typeof readLocalEnvironment>>,
  root: URL,
  schema: string,
  domain: 'assets' | 'provider',
) {
  assert(
    root.protocol === 'postgresql:' &&
      root.hostname === '127.0.0.1' &&
      root.port === dev.values.MIO_LOCAL_POSTGRES_PORT &&
      root.pathname === (domain === 'assets' ? '/mio_assets_dev' : '/mio_dev') &&
      root.username === 'mio' &&
      !root.search &&
      !root.hash &&
      /^mio_canvas_live_[a-f0-9]{32}$/.test(schema),
    'CANVAS_LIVE_BUSINESS_DATABASE',
  );
  const management = new URL(root);
  management.username = 'mio_admin';
  management.password = dev.values.MIO_LOCAL_POSTGRES_PASSWORD!;
  const admin = new Pool({
    connectionString: management.toString(),
    max: 1,
    query_timeout: 8000,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
  });
  try {
    if (domain === 'assets') {
      const { rows } = await admin.query<{ installed: boolean }>(
        "SELECT to_regclass('public.mio_assets') IS NOT NULL AND EXISTS(SELECT FROM pg_extension WHERE extname='pg_trgm') AS installed",
      );
      assert(rows[0]?.installed, 'CANVAS_LIVE_ASSET_BASELINE');
    }
    await admin.query('CREATE SCHEMA ' + schema + ' AUTHORIZATION mio');
  } finally {
    await admin.end();
  }
  const privateTarget = new URL(root);
  privateTarget.searchParams.set('options', '-csearch_path=' + schema);
  return privateTarget.toString();
}

export async function readRetainedCanvas(task: Awaited<ReturnType<typeof prepareCanvasLive>>) {
  const { dev, evidence, config } = task;
  assert(evidence.retainedPath, 'CANVAS_LIVE_RETAINED_PATH');
  const observations = readFileSync(evidence.retainedPath, 'utf8')
    .trim()
    .split('\n')
    .map((line): { event: string; [key: string]: unknown } => JSON.parse(line));
  const schema = observations.find(({ event }) => event === 'business-schema')?.schema;
  const canvasId = observations.find(({ event }) => event === 'canvas-context')?.canvasId;
  const video = observations.find(({ event }) => event === 'video-source');
  const totals = observations.find(({ event }) => event === 'supplier-totals');
  const complete = observations.at(-1)?.event === 'run-result';
  assert(
    typeof schema === 'string' &&
      /^mio_canvas_live_[a-f0-9]{32}$/.test(schema) &&
      typeof canvasId === 'string' &&
      /^[a-f0-9-]{36}$/.test(canvasId) &&
      typeof video?.assetId === 'string' &&
      /^[a-f0-9-]{36}$/.test(video.assetId) &&
      video.source === 'supplier-video' &&
      totals?.postsAllowed === 4 &&
      totals.blocked === 0 &&
      complete,
    'CANVAS_LIVE_RETAINED_EVIDENCE',
  );
  const assetTarget = new URL(config.databaseURL);
  const authTarget = new URL(dev.runtime.MIO_AUTH_DATABASE_URL!);
  const providerTarget = new URL(dev.runtime.MIO_PROVIDERS_DATABASE_URL!);
  assert(
    authTarget.href === providerTarget.href &&
      assetTarget.pathname === '/mio_assets_dev' &&
      authTarget.pathname === '/mio_dev' &&
      [assetTarget, authTarget].every(
        (url) =>
          url.protocol === 'postgresql:' &&
          url.hostname === '127.0.0.1' &&
          url.port === dev.values.MIO_LOCAL_POSTGRES_PORT &&
          url.username === 'mio' &&
          !url.search &&
          !url.hash,
      ),
    'CANVAS_LIVE_RETAINED_TARGET',
  );
  assetTarget.searchParams.set('options', '-csearch_path=' + schema);
  const assets = readOnlyDatabase(assetTarget.href);
  const auth = readOnlyDatabase(authTarget.href);
  try {
    const owner = await probeIdentity(auth);
    await assertBusinessTables(assets, schema);
    const selected = await assets.query<{
      materialId: string | null;
      materialOriginalKey: string | null;
    }>(
      `
      SELECT m.id AS "materialId", original.raw_key AS "materialOriginalKey"
        FROM mio_canvases c
        JOIN mio_assets v ON v.id=$3 AND v.owner_id=c.owner_id AND v.state='ready'
        JOIN mio_asset_history h ON h.owner_id=c.owner_id AND h.asset_id=v.id AND h.state='active'
        LEFT JOIN mio_materials m ON m.owner_id=c.owner_id AND m.state='active'
        LEFT JOIN mio_assets original ON original.id=m.source_asset_id AND original.owner_id=c.owner_id
       WHERE c.id=$1 AND c.owner_id=$2 AND v.content_type LIKE 'video/%'
    `,
      [canvasId, owner.userId, video.assetId],
    );
    assert(selected.rowCount === 1, 'CANVAS_LIVE_RETAINED_OWNER');
    const received = await assets.query<{
      id: string;
      operation: string;
      status: string;
      error_code: string | null;
    }>(
      `
      SELECT id,operation,status,error_code FROM mio_canvas_executions
       WHERE canvas_id=$1 AND owner_id=$2 AND operation=ANY($3)
       ORDER BY list_order
    `,
      [
        canvasId,
        owner.userId,
        ['text.generate', 'image.generate', 'audio.generate', 'video.generate'],
      ],
    );
    assert(received.rowCount === 4, 'CANVAS_LIVE_RETAINED_EXECUTIONS');
    return {
      canvasId,
      schema,
      ownerId: owner.userId,
      config: { ...config, databaseURL: assetTarget.href },
      sourceAssetId: video.assetId,
      materialId: selected.rows[0]!.materialId ?? undefined,
      materialOriginalKey: selected.rows[0]!.materialOriginalKey ?? undefined,
      received: received.rows,
    };
  } finally {
    await drainResources([() => auth.end(), () => assets.end()]);
  }
}

export async function provisionBusinessSchema(
  dev: Awaited<ReturnType<typeof readLocalEnvironment>>,
  config: AssetConfig,
  ownerId: string,
  record: RecordEvent,
) {
  const providerRoot = new URL(dev.runtime.MIO_PROVIDERS_DATABASE_URL!);
  const assetsRoot = new URL(config.databaseURL);
  assert(
    providerRoot.toString() === new URL(dev.runtime.MIO_AUTH_DATABASE_URL!).toString(),
    'CANVAS_LIVE_PROVIDER_AUTH_SCOPE',
  );
  assert(
    [providerRoot, assetsRoot].every(
      (root) =>
        root.protocol === 'postgresql:' &&
        root.hostname === '127.0.0.1' &&
        root.port === dev.values.MIO_LOCAL_POSTGRES_PORT &&
        root.username === 'mio' &&
        !root.search &&
        !root.hash,
    ),
    'CANVAS_LIVE_DEV_DOMAIN_TARGETS',
  );
  assert(
    providerRoot.pathname === '/mio_dev' && assetsRoot.pathname === '/mio_assets_dev',
    'CANVAS_LIVE_DEV_DOMAIN_DATABASES',
  );
  const schema = 'mio_canvas_live_' + randomUUID().replaceAll('-', '');
  record('business-schema-planned', { schema });
  const databaseURL = await createProbeSchema(dev, assetsRoot, schema, 'assets');
  const audioURL = await createProbeSchema(dev, providerRoot, schema, 'provider');
  record('business-schema', { schema, retained: true, splitDomainDatabases: true });
  const audio = new Pool({ connectionString: audioURL, max: 1, connectionTimeoutMillis: 5000 });
  try {
    const client = await audio.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '5s'");
      const { rows } = await client.query<{ schema: string; database: string }>(
        'SELECT current_schema() AS schema,current_database() AS database',
      );
      assert(
        rows[0]?.schema === schema && rows[0].database === 'mio_dev',
        'CANVAS_LIVE_PRIVATE_AUDIO_SCOPE',
      );
      // A private initialization starts empty. The legacy voice-preview backfill does not read public owners.
      await client.query(`CREATE TEMP VIEW mio_provider_voices AS
        SELECT * FROM public.mio_provider_voices WHERE false;
        CREATE TEMP VIEW mio_provider_configs AS
        SELECT id,owner_id FROM public.mio_provider_configs WHERE false`);
      await client.query(audioSchemaSQL);
      await assertBusinessTables(client, schema, audioTables);
      const count = await client.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM mio_audio_asset_outbox',
      );
      assert(count.rows[0]?.count === 0, 'CANVAS_LIVE_PRIVATE_AUDIO_SEED');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await audio.end();
  }
  const pool = new Pool({ connectionString: databaseURL, max: 1, connectionTimeoutMillis: 5000 });
  let materialId: string | undefined;
  let materialOriginalKey: string | undefined;
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '5s'");
      const identity = await client.query<{ schema: string; database: string }>(
        'SELECT current_schema() AS schema,current_database() AS database',
      );
      assert(
        identity.rows[0]?.schema === schema && identity.rows[0].database === 'mio_assets_dev',
        'CANVAS_LIVE_PRIVATE_MIGRATION_SCOPE',
      );
      await client.query(assetSchemaSQL);
      await client.query(computeSchemaSQL);
      await client.query(generationSchemaSQL);
      await client.query(materialSchemaSQL);
      const copied = await client.query<{ id: string }>(
        `SELECT m.id FROM public.mio_materials m JOIN public.mio_material_groups g
          ON g.id=m.group_id AND g.owner_id=m.owner_id
          WHERE m.owner_id=$1 AND m.state='active' AND g.state='ready'
            AND (m.source_asset_id IS NULL OR EXISTS(SELECT FROM public.mio_assets a
                WHERE a.id=m.source_asset_id AND a.owner_id=m.owner_id AND a.state='ready'
                  AND a.raw_key IS NOT NULL AND NOT EXISTS(SELECT FROM public.mio_asset_gc_objects gc
                    WHERE gc.object_key=a.raw_key AND gc.state IN ('pending','deleting','deleted'))))
          ORDER BY m.created_at LIMIT 1`,
        [ownerId],
      );
      materialId = copied.rows[0]?.id;
      if (materialId) {
        const projected = await client.query<{ raw_key: string }>(
          `INSERT INTO mio_assets
          SELECT (jsonb_populate_record(NULL::mio_assets,to_jsonb(a)||jsonb_build_object(
            'staging_key','mio/staging/'||gen_random_uuid()::text,
            'staging_deleted_at',clock_timestamp(),'lease_id',NULL,'lease_until',NULL
          ))).*
            FROM public.mio_assets a JOIN public.mio_materials m ON m.source_asset_id=a.id
           WHERE m.owner_id=$1 AND m.id=$2 AND a.owner_id=$1 AND a.state='ready' AND a.raw_key IS NOT NULL
           RETURNING raw_key`,
          [ownerId, materialId],
        );
        materialOriginalKey = projected.rows[0]?.raw_key;
        await client.query(
          `INSERT INTO mio_material_groups
          SELECT (jsonb_populate_record(NULL::mio_material_groups,to_jsonb(g))).*
            FROM public.mio_material_groups g JOIN public.mio_materials m ON m.group_id=g.id
           WHERE m.owner_id=$1 AND m.id=$2 AND g.owner_id=$1`,
          [ownerId, materialId],
        );
        await client.query(
          `INSERT INTO mio_materials
          SELECT (jsonb_populate_record(NULL::mio_materials,to_jsonb(m))).*
            FROM public.mio_materials m WHERE m.owner_id=$1 AND m.id=$2`,
          [ownerId, materialId],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    await migrateCanvasSchema(databaseURL);
    await assertBusinessTables(pool, schema);
    return { config: { ...config, databaseURL }, schema, materialId, materialOriginalKey };
  } finally {
    await pool.end();
  }
}
