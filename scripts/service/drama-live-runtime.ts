import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, rmdir } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { readAssetConfig } from '../../src/assets/config.ts';
import { createCosStorage } from '../../src/integrations/cos.ts';
import { probeCode } from './drama-live-http.ts';
import type { Evidence } from './drama-live-http.ts';
import { localWorkerEnvironment } from './local-compute-environment.ts';
import { readLocalEnvironment } from './local-environment.ts';
import { launcher, prepareProfile } from './profile.ts';

const AUDIO_STREAM = 'mio.compute.audio.results.v1';
const DERIVATIVE_DUE =
  "job_id IS NULL AND error_code IS NULL AND next_attempt_at<=now()+interval '20 minutes'";
const MANAGED_QUEUES = [
  'mio.compute.media.encode',
  'mio.compute.media.probe',
  'mio.compute.media.control',
  'mio.compute.media.results',
  'mio.compute.commands.v1',
  'mio.compute.results.v1',
  'mio.compute.video.probe.commands.v1',
  'mio.compute.audio.commands.v1',
  AUDIO_STREAM,
];

const openOwner = (table: string) =>
  `NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=${table}.owner_id)`;

const assetActivity = {
  mio_drama_operations: `state='pending' AND ${openOwner('mio_drama_operations')}`,
  mio_drama_tasks: `${openOwner('mio_drama_tasks')} AND (
    state IN ('pending','running')
    OR (action IN ('subject_image','subject_edit','shot_image','shot_image_edit') AND state='unknown'
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(output) item
        JOIN mio_image_jobs j ON j.id=(item->>'jobId')::uuid AND j.owner_id=mio_drama_tasks.owner_id
        WHERE item->>'status'='unknown' AND j.state NOT IN ('unknown','materialization_failed')
      ))
    OR (action IN ('shot_frame','shot_video_trim') AND state='unknown'
      AND EXISTS (
        SELECT 1 FROM mio_media_jobs j WHERE j.owner_id=mio_drama_tasks.owner_id
        AND j.request_id=(mio_drama_tasks.input#>>'{request,requestId}')::uuid
        AND j.state<>'reconciling'
      ))
    OR (action='shot_video'
      AND (state='unknown' OR (state IN ('failed','conflicted') AND output @? '$[*].recovery'))
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(input->'targets') WITH ORDINALITY v(target,position)
        JOIN mio_video_jobs j ON j.owner_id=mio_drama_tasks.owner_id AND j.request_id=(v.target#>>'{request,requestId}')::uuid
        CROSS JOIN LATERAL (SELECT mio_drama_tasks.output->(v.position::integer-1) AS data) r
        WHERE (r.data->>'status'='unknown' AND (
          r.data->>'jobId' IS NULL OR j.state NOT IN ('unknown','materialization_failed')))
        OR (r.data ? 'recovery' AND (
          j.state<>r.data#>>'{recovery,nativeState}'
          OR EXISTS (SELECT 1 FROM mio_video_outputs o WHERE o.job_id=j.id AND o.phase='registered'
            AND NOT (r.data#>'{recovery,observedIndexes}' @> jsonb_build_array(o.output_index)))
        ))
      )))`,
  mio_image_jobs: "state IN ('accepted','submitted','processing','materializing')",
  mio_video_jobs: "state IN ('accepted','submitted','processing','materializing')",
  mio_compute_jobs: "state IN ('accepted','queued','running')",
  mio_media_jobs: "state IN ('accepted','queued','running','reconciling','cancel_requested')",
  mio_media_outbox: 'sent_at IS NULL',
  mio_compute_outbox: 'sent_at IS NULL',
  mio_drama_composition_renders: `${openOwner('mio_drama_composition_renders')} AND (
    state IN ('pending','running') OR (state='unknown' AND EXISTS(
      SELECT 1 FROM mio_media_jobs j WHERE j.owner_id=mio_drama_composition_renders.owner_id
      AND j.request_id=mio_drama_composition_renders.native_request_id AND j.state<>'reconciling'
    )))`,
  mio_drama_exports: `${openOwner('mio_drama_exports')} AND (
    state IN ('pending','running') OR (state='unknown' AND next_attempt_at<'infinity'::timestamptz)
    OR (state='unknown' AND NOT EXISTS(
      SELECT 1 FROM mio_drama_episodes ep
      WHERE ep.owner_id=mio_drama_exports.owner_id AND ep.project_id=mio_drama_exports.project_id
      AND ep.id=mio_drama_exports.episode_id
    )))`,
};
const providerActivity = {
  mio_audio_jobs: "status IN ('queued','submitted','materializing')",
  // Count the full open backlog. A later event can become claimable as soon as its prior event commits.
  mio_audio_asset_outbox: `delivered_at IS NULL AND ${openOwner('mio_audio_asset_outbox')}`,
  mio_audio_creation_outbox: `delivered_at IS NULL AND dead_lettered_at IS NULL
    AND ${openOwner('mio_audio_creation_outbox')}`,
};

interface Queue {
  name: string;
  type: string;
  messages_ready: number;
  messages_unacknowledged: number;
  consumers: number;
}

async function queues(values: NodeJS.ProcessEnv): Promise<Queue[]> {
  const authorization = Buffer.from(`mio-dev-admin:${values.MIO_LOCAL_RABBITMQ_PASSWORD}`).toString(
    'base64',
  );
  const response = await fetch(
    `http://127.0.0.1:${values.MIO_LOCAL_RABBITMQ_MANAGEMENT_PORT}/api/queues/mio-dev`,
    {
      headers: { authorization: `Basic ${authorization}` },
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    },
  );
  assert(response.ok, 'DRAMA_PROBE_BROKER_MANAGEMENT_UNAVAILABLE');
  return (await response.json()) as Queue[];
}

function poolFor(url: string | undefined, database: string, port: string | undefined, max = 1) {
  assert(url && port, 'DRAMA_PROBE_DATABASE_UNCONFIGURED');
  const target = new URL(url);
  assert(
    target.hostname === '127.0.0.1' && target.port === port && target.pathname === `/${database}`,
    'DRAMA_PROBE_DATABASE_TARGET',
  );
  return new Pool({
    connectionString: url,
    application_name: 'mio-drama-live-probe',
    max,
    connectionTimeoutMillis: 5_000,
    query_timeout: 5_000,
  });
}

async function scheduledDerivatives(assets: Pool) {
  const { rows } = await assets.query<{ request_id: string }>(
    `SELECT request_id FROM mio_asset_derivative_intents WHERE ${DERIVATIVE_DUE} ORDER BY request_id`,
  );
  return rows.map(({ request_id }) => request_id);
}

async function holdExistingDerivatives(
  assets: Pool,
  ids: readonly string[],
  record: Evidence,
  onLost: () => void,
) {
  if (!ids.length) return undefined;
  assert(ids.length <= 4, 'DRAMA_PROBE_DERIVATIVE_SCOPE_CHANGED');
  const lease = await assets.connect();
  lease.once('error', onLost);
  try {
    await lease.query('BEGIN');
    await lease.query("SET LOCAL idle_in_transaction_session_timeout='20min'");
    const locked = await lease.query(
      `SELECT request_id FROM mio_asset_derivative_intents
       WHERE request_id=ANY($1::uuid[]) AND ${DERIVATIVE_DUE}
       FOR UPDATE NOWAIT`,
      [ids],
    );
    assert(locked.rowCount === ids.length, 'DRAMA_PROBE_DERIVATIVE_SCOPE_CHANGED');
    record('existing-derivatives-held', { count: ids.length });
    return lease;
  } catch (error) {
    await lease.query('ROLLBACK').catch(() => {});
    lease.removeListener('error', onLost);
    lease.release();
    throw error;
  }
}

async function releaseExistingDerivatives(
  lease: PoolClient,
  ids: readonly string[],
  record: Evidence,
) {
  try {
    const unchanged = await lease.query(
      `SELECT request_id FROM mio_asset_derivative_intents
       WHERE request_id=ANY($1::uuid[]) AND ${DERIVATIVE_DUE}`,
      [ids],
    );
    assert(unchanged.rowCount === ids.length, 'DRAMA_PROBE_DERIVATIVE_SCOPE_CHANGED');
    record('existing-derivatives-retained', { count: ids.length });
  } finally {
    await lease.query('ROLLBACK').catch(() => {});
    lease.release();
  }
}

async function activity(pool: Pool, tables: Record<string, string>) {
  const counts: Record<string, number> = {};
  for (const [table, condition] of Object.entries(tables)) {
    const relation = await pool.query<{ exists: boolean }>(
      'SELECT to_regclass($1) IS NOT NULL AS exists',
      [table],
    );
    if (!relation.rows[0]?.exists) continue;
    // Both table and condition come from the fixed preflight lists above.
    const result = await pool.query<{ count: number }>(
      `SELECT count(*)::int FROM ${table} WHERE ${condition}`,
    );
    counts[table] = result.rows[0]!.count;
  }
  return counts;
}

async function otherDatabaseClients(pool: Pool) {
  const { rows } = await pool.query<{ count: number }>(
    `SELECT count(*)::int FROM pg_stat_activity WHERE datname=current_database()
      AND backend_type='client backend' AND pid<>pg_backend_pid()
      AND application_name<>'mio-drama-live-probe'`,
  );
  return rows[0]!.count;
}

interface AudioProtection {
  eventId: string;
  ownerId: string;
  recordId: string;
  assetId: string;
}

// The provider migration can backfill one pre-existing ready Test recording.
// Match its deterministic holder-only event and verify the same owner's original.
async function legacyAudioProtection(
  pending: number,
  providers: Pool,
  assets: Pool,
  ownerEmail: string,
  runtime: NodeJS.ProcessEnv,
  record: Evidence,
): Promise<AudioProtection | undefined> {
  if (pending !== 1) return undefined;
  const { rows } = await providers.query<AudioProtection>(
    `SELECT o.event_id AS "eventId",r.owner_id AS "ownerId",r.id AS "recordId",r.asset_id AS "assetId"
     FROM mio_audio_records r
     JOIN "user" u ON u.id=r.owner_id
     JOIN mio_audio_jobs j ON j.id=r.job_id AND j.owner_id=r.owner_id AND j.status='ready'
     JOIN mio_audio_asset_outbox o ON o.event_id=md5('mio:audio-record-holder:'||r.id::text)::uuid
         AND o.owner_id=r.owner_id AND o.delivered_at IS NULL
     WHERE u.email=$1 AND r.completed_at IS NULL AND o.payload=jsonb_build_object(
       'ownerId',r.owner_id,'holders',jsonb_build_array(jsonb_build_object(
         'holderType','audio_record','holderId',r.id,'assetIds',jsonb_build_array(r.asset_id))))
       AND ${openOwner('r')}`,
    [ownerEmail.trim().toLowerCase()],
  );
  const event = rows[0];
  if (!event) return undefined;
  const original = (
    await assets.query<{ raw_key: string; size_bytes: string }>(
      "SELECT raw_key,size_bytes FROM mio_assets WHERE owner_id=$1 AND id=$2 AND state='ready'",
      [event.ownerId, event.assetId],
    )
  ).rows[0];
  const config = readAssetConfig(runtime);
  assert(config && original?.raw_key, 'DRAMA_PROBE_LEGACY_AUDIO_ORIGINAL_MISSING');
  const info = await createCosStorage(config).head(original.raw_key, AbortSignal.timeout(5_000));
  assert(info.size === Number(original.size_bytes), 'DRAMA_PROBE_LEGACY_AUDIO_ORIGINAL_SIZE');
  record('legacy-audio-protection', { sameOwner: true, originals: 1, pending: 1 });
  return event;
}

async function confirmAudioProtection(
  event: AudioProtection,
  providers: Pool,
  assets: Pool,
  record: Evidence,
) {
  for (let attempt = 0; attempt < 15; attempt += 1) {
    const delivery = await providers.query(
      'SELECT 1 FROM mio_audio_asset_outbox WHERE event_id=$1 AND delivered_at IS NOT NULL',
      [event.eventId],
    );
    if (delivery.rowCount) {
      const holder = await assets.query(
        `SELECT 1 FROM mio_asset_holders WHERE holder_type='audio_record'
         AND owner_id=$1 AND holder_id=$2 AND asset_id=$3`,
        [event.ownerId, event.recordId, event.assetId],
      );
      assert(holder.rowCount === 1, 'DRAMA_PROBE_LEGACY_AUDIO_HOLDER_MISSING');
      record('legacy-audio-protection', { sameOwner: true, originals: 1, pending: 0, holders: 1 });
      return;
    }
    await delay(1_000);
  }
  throw new Error('DRAMA_PROBE_LEGACY_AUDIO_PROTECTION_DEFERRED');
}

function journalActivity(worker: NodeJS.ProcessEnv) {
  const directory = worker.MIO_COMPUTE_DIRECTORY!;
  const journal = new DatabaseSync(join(directory, 'journal.sqlite3'), { readOnly: true });
  try {
    const metadata = journal.prepare('SELECT instance_id, schema_version FROM metadata').get();
    assert(
      metadata &&
        metadata.instance_id === worker.MIO_COMPUTE_INSTANCE_ID &&
        typeof metadata.schema_version === 'number',
      'DRAMA_PROBE_WORKER_IDENTITY',
    );
    const count = (sql: string) => Number(journal.prepare(sql).get()?.count ?? 0);
    const hasMedia = count(
      "SELECT count(*) AS count FROM sqlite_master WHERE name='media_attempts'",
    );
    const phaseColumn =
      hasMedia &&
      count("SELECT count(*) AS count FROM pragma_table_info('media_attempts') WHERE name='phase'");
    return {
      transcode: count(
        "SELECT count(*) AS count FROM attempts WHERE phase NOT IN ('succeeded','failed')",
      ),
      transcodeUnconfirmed: count('SELECT count(*) AS count FROM events WHERE confirmed=0'),
      media: hasMedia
        ? count(
            `SELECT count(*) AS count FROM media_attempts
             WHERE ${phaseColumn ? 'phase' : "json_extract(body,'$.phase')"} NOT IN ('succeeded','failed','cancelled')`,
          )
        : 0,
      mediaUnconfirmed: hasMedia
        ? count('SELECT count(*) AS count FROM media_events WHERE confirmed=0')
        : 0,
    };
  } finally {
    journal.close();
  }
}

function isListening(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.setTimeout(800);
    const finish = (listening: boolean) => {
      socket.destroy();
      done(listening);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

async function loopbackPort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object', 'DRAMA_PROBE_LOOPBACK_PORT');
  await new Promise<void>((ok, fail) => server.close((error) => (error ? fail(error) : ok())));
  return address.port;
}

async function sharedPreflight(
  dev: Awaited<ReturnType<typeof readLocalEnvironment>>,
  worker: NodeJS.ProcessEnv,
  assets: Pool,
  providers: Pool,
  record: Evidence,
  ownerEmail: string,
) {
  async function inspect<T>(check: string, pending: Promise<T>) {
    try {
      return await pending;
    } catch (error) {
      record('dev-preflight-failed', { check, code: probeCode(error) });
      throw error;
    }
  }
  const [
    activeQueues,
    mediaWork,
    providerWork,
    existingApp,
    routeCounts,
    assetsClients,
    providersClients,
    derivatives,
  ] = await Promise.all([
    inspect('queues', queues(dev.values)),
    inspect('asset-activity', activity(assets, assetActivity)),
    inspect('provider-activity', activity(providers, providerActivity)),
    inspect('app-port', isListening(Number(dev.values.MIO_PORT))),
    inspect(
      'provider-routes',
      providers.query<{ operation: string; count: number }>(
        'SELECT operation,count(*)::int FROM mio_provider_model_routes WHERE enabled GROUP BY operation',
      ),
    ),
    inspect('assets-clients', otherDatabaseClients(assets)),
    inspect('providers-clients', otherDatabaseClients(providers)),
    inspect('scheduled-derivatives', scheduledDerivatives(assets)),
  ]);
  const audioProtection = await inspect(
    'legacy-audio-protection',
    legacyAudioProtection(
      providerWork.mio_audio_asset_outbox ?? 0,
      providers,
      assets,
      ownerEmail,
      dev.runtime,
      record,
    ),
  );
  const journal = await inspect(
    'worker-journal',
    Promise.resolve().then(() => journalActivity(worker)),
  );
  const commands = MANAGED_QUEUES.map((name) => {
    const queue = activeQueues.find((item) => item.name === name);
    assert(queue, 'DRAMA_PROBE_QUEUE_MISSING');
    if (name === AUDIO_STREAM) assert(queue.type === 'stream', 'DRAMA_PROBE_AUDIO_STREAM_REQUIRED');
    return {
      name,
      ready: queue.messages_ready,
      unacked: queue.messages_unacknowledged,
      consumers: queue.consumers,
    };
  });
  record('dev-preflight', {
    database: ['mio_dev', 'mio_assets_dev'],
    queues: commands,
    mediaWork,
    providerWork,
    databaseClients: { assets: assetsClients, providers: providersClients },
    existingApp,
    journal,
    existingScheduledDerivatives: derivatives.length,
    routes: routeCounts.rows,
  });
  const liveWorkerQueue = activeQueues.some(
    ({ name, consumers, messages_ready, messages_unacknowledged }) =>
      name.startsWith('mio.compute.worker.control.') &&
      (consumers > 0 || messages_ready > 0 || messages_unacknowledged > 0),
  );
  assert(
    !existingApp &&
      assetsClients === 0 &&
      providersClients === 0 &&
      !liveWorkerQueue &&
      commands.every(
        ({ name, ready, unacked, consumers }) =>
          !unacked && !consumers && (name === AUDIO_STREAM || !ready),
      ) &&
      [...Object.values(mediaWork), ...Object.values(journal)].every((count) => count === 0) &&
      Object.entries(providerWork).every(
        ([table, count]) =>
          count === (table === 'mio_audio_asset_outbox' && audioProtection ? 1 : 0),
      ),
    'DRAMA_PROBE_SHARED_DEV_BUSY',
  );
  return { audioProtection, derivatives };
}

function runOnce(command: string, args: string[], env: NodeJS.ProcessEnv, failure: string) {
  const result = spawnSync(command, args, { env, stdio: 'ignore', timeout: 120_000 });
  assert(result.status === 0, failure);
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  if (!(await Promise.race([exited.then(() => true), delay(25_000, false, { ref: false })]))) {
    child.kill('SIGKILL');
    await exited;
  }
}

export async function withDevCandidate(
  devRoot: string,
  directory: string,
  record: Evidence,
  ownerEmail: string,
  run: (origin: string, pools: { pool: Pool; providers: Pool }) => Promise<void>,
) {
  const dev = await readLocalEnvironment('dev', devRoot);
  const port = dev.values.MIO_LOCAL_POSTGRES_PORT;
  const assets = poolFor(dev.runtime.MIO_ASSETS_DATABASE_URL, 'mio_assets_dev', port, 2);
  const providers = poolFor(dev.runtime.MIO_PROVIDERS_DATABASE_URL, 'mio_dev', port);
  const worker = localWorkerEnvironment('dev', dev.values, dev.host, devRoot);
  const lock = join(devRoot, '.runtime/dev/drama-live.lock');
  let owned = false;
  let derivativesLease: PoolClient | undefined;
  let derivativesIds: string[] = [];
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const children: ChildProcess[] = [];
  let stopReason: string | undefined;
  let stopping: Promise<void> | undefined;
  const stopAll = () =>
    (stopping ??= (async () => {
      for (const child of children.slice().reverse()) await stop(child);
    })());
  const requestStop = (reason: string) => {
    if (!stopReason) {
      stopReason = reason;
      record('dev-stop-requested', { reason });
    }
    void stopAll().catch(() => {});
  };
  const interrupt = () => requestStop('DRAMA_PROBE_INTERRUPTED');
  const lostLease = () => requestStop('DRAMA_PROBE_DERIVATIVE_LEASE_LOST');
  const ensureRunning = () => assert(!stopReason, stopReason);
  try {
    await mkdir(lock, { mode: 0o700 });
    owned = true;
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
    const before = await sharedPreflight(dev, worker, assets, providers, record, ownerEmail);
    ensureRunning();
    const origin = `http://127.0.0.1:${await loopbackPort()}`;
    const home = resolve('.runtime/dev/dsh');
    assert(home !== dev.runtime.DSH_HOME, 'DRAMA_PROBE_ISOLATED_DSH_HOME_REQUIRED');
    const appEnv: NodeJS.ProcessEnv = {
      ...dev.runtime,
      DSH_HOME: home,
      DSH_AGENTS_HOME: join(home, 'agents'),
      MIO_HOST: '127.0.0.1',
      MIO_PORT: new URL(origin).port,
      MIO_AUTH_BASE_URL: origin,
      MIO_COMPUTE_ENABLED: 'true',
      MIO_GENERATIONS_ENABLED: 'true',
      MIO_VIDEO_GENERATIONS_ENABLED: 'true',
      MIO_DRAMA_PROBE_AUDIT_DIRECTORY: directory,
      MIO_RUN_LIVE_DRAMA: 'yes',
    };
    // The probe has no administrative, GC deletion, material-auth, or SMS operations.
    if (appEnv.MIO_ADMIN_ENABLED === 'true') appEnv.MIO_PROVIDERS_CATALOG_WHITELIST = 'true';
    delete appEnv.MIO_ADMIN_ENABLED;
    delete appEnv.MIO_ASSETS_GC_DELETE_ENABLED;
    delete appEnv.MIO_MATERIALS_ENABLED;
    delete appEnv.MIO_MATERIALS_PUBLIC_BASE_URL;
    delete appEnv.MIO_AUTH_SMS_ENABLED;
    delete appEnv.NODE_OPTIONS;
    delete worker.NODE_OPTIONS;
    assert(appEnv.MIO_GENERATIONS_DATA_DIR, 'DRAMA_PROBE_GENERATION_DIRECTORY');
    await access(appEnv.MIO_GENERATIONS_DATA_DIR);
    ensureRunning();
    runOnce('pnpm', ['build'], dev.host, 'DRAMA_PROBE_BUILD_FAILED');
    record('candidate-built');
    for (const domain of [
      'auth',
      'providers',
      'conversations',
      'assets',
      'materials',
      'compute',
      'generations',
      'drama',
    ]) {
      runOnce(
        process.execPath,
        [`scripts/service/migrate-${domain}.ts`, '--apply'],
        appEnv,
        `DRAMA_PROBE_MIGRATION_${domain.toUpperCase()}_FAILED`,
      );
      record('migration', { domain, status: 'current' });
    }
    const materialReferences = await assets.query(
      'SELECT owner_id,request_id,input_index FROM mio_material_references LIMIT 0',
    );
    assert(materialReferences.fields.length === 3, 'DRAMA_PROBE_MATERIAL_SCHEMA');
    record('migration-table', { table: 'mio_material_references', readable: true });
    const { audioProtection, derivatives } = await sharedPreflight(
      dev,
      worker,
      assets,
      providers,
      record,
      ownerEmail,
    );
    ensureRunning();
    assert.deepEqual(derivatives, before.derivatives, 'DRAMA_PROBE_DERIVATIVE_SCOPE_CHANGED');
    derivativesIds = derivatives;
    derivativesLease = await holdExistingDerivatives(assets, derivativesIds, record, lostLease);
    expiry = setTimeout(() => requestStop('DRAMA_PROBE_DEV_WINDOW_EXPIRED'), 18 * 60_000);
    ensureRunning();
    await prepareProfile(home, resolve('.'));
    const launch = (name: string, command: string[], env: NodeJS.ProcessEnv, cwd?: string) => {
      ensureRunning();
      const child = spawn(process.execPath, command, { env, cwd, stdio: 'ignore' });
      child.once('error', () => record('process-start-error', { name }));
      child.once('exit', (code, signal) => record('process-exit', { name, code, signal }));
      children.push(child);
      return child;
    };
    const b = launch('B', [resolve('compute/dist/main.js'), 'start'], worker);
    for (let attempt = 0; attempt < 30; attempt++) {
      ensureRunning();
      assert(b.pid && b.exitCode === null, 'DRAMA_PROBE_WORKER_EARLY_EXIT');
      const current = await queues(dev.values);
      ensureRunning();
      const ready = [
        'mio.compute.media.encode',
        'mio.compute.media.probe',
        'mio.compute.audio.commands.v1',
      ].every((name) => current.some((queue) => queue.name === name && queue.consumers === 1));
      if (ready) break;
      assert(attempt < 29, 'DRAMA_PROBE_WORKER_NOT_READY');
      await delay(1_000);
    }
    record('compute-worker-ready');
    const a = launch(
      'A',
      ['--import', resolve('scripts/service/drama-live-audit.ts'), launcher(), '--profile', 'mio'],
      appEnv,
      home,
    );
    for (let attempt = 0; attempt < 60; attempt++) {
      ensureRunning();
      assert(a.pid && a.exitCode === null, 'DRAMA_PROBE_APP_EARLY_EXIT');
      const ready = await fetch(`${origin}/readyz`, {
        redirect: 'error',
        signal: AbortSignal.timeout(1_500),
      }).catch(() => null);
      ensureRunning();
      if (ready?.ok) {
        await ready.body?.cancel();
        record('profile-ready', { origin, status: ready.status });
        if (audioProtection)
          await confirmAudioProtection(audioProtection, providers, assets, record);
        ensureRunning();
        await run(origin, { pool: assets, providers });
        ensureRunning();
        return;
      }
      await ready?.body?.cancel();
      await delay(500);
    }
    throw new Error('DRAMA_PROBE_APP_NOT_READY');
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    try {
      await stopAll();
    } finally {
      try {
        if (derivativesLease) {
          derivativesLease.removeListener('error', lostLease);
          await releaseExistingDerivatives(derivativesLease, derivativesIds, record);
        }
      } finally {
        clearTimeout(expiry);
        await Promise.all([assets.end(), providers.end()]);
        if (owned) await rmdir(lock);
      }
    }
  }
}
