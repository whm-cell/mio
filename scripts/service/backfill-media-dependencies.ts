import {
  isMediaDependencyVideo as validVideo,
  readMediaDependencySource as sourceSnapshot,
  matchesMediaDependencySource as matchesSource,
  matchesMediaDependencyFile as matchesFile,
  validateMediaDependencyFiles as validFiles,
} from '../../src/asset-library/media-dependency-snapshot.ts';
import type {
  MediaDependencyJob as Job,
  MediaDependencyFile as File,
  MediaDependencyAsset as Asset,
} from '../../src/asset-library/media-dependency-snapshot.ts';
import { Pool } from 'pg';
import type { PoolClient, QueryResult } from 'pg';
import { MEDIA_MAX_FILES } from '@mio/compute-contracts';
import { readAssetDatabaseURL } from '../../src/assets/config.ts';
import { checkAssetSchema } from '../../src/assets/schema.ts';
import { checkAssetLibrarySchema } from '../../src/asset-library/schema.ts';
import { bindLibraryReference } from '../../src/asset-library/store.ts';
import { bindMediaDerivatives } from '../../src/asset-library/media-dependencies.ts';
import { checkComputeSchema } from '../../src/compute/schema.ts';

type Intent = {
  asset_id: string;
  owner_id: string;
  profile: string;
  job_id: string | null;
  error_code: string | null;
};
type Detail = { source: 'intent' | 'job' | 'reference' | 'dependency'; id: string; code: string };
const apply = process.argv.slice(2).includes('--apply');
const report = {
  pending_intents: 0,
  derivative_jobs: 0,
  files: 0,
  missing_reference: 0,
  missing_dependency: 0,
  invalid_source: 0,
  invalid_file: 0,
  conflict: 0,
  // Missing positions successfully bound in transactions whose COMMIT was acknowledged.
  // Concurrent identical binds can satisfy these; these are not INSERT row counts.
  bound_refs: 0,
  bound_deps: 0,
  covered_refs: 0,
  covered_deps: 0,
  references_scanned: 0,
  dependencies_scanned: 0,
  invalid_reference: 0,
  retained_unknown_reference: 0,
  retained_noncurrent_reference: 0,
  mismatched_reference: 0,
  retained_unknown_dependency: 0,
  retained_noncurrent_dependency: 0,
  mismatched_dependency: 0,
  details: [] as Detail[],
  omitted_details: 0,
  cleanup_failures: 0,
};
let stopSignal: NodeJS.Signals | null = null;
let connectionFailed = false;
function interrupt(signal: NodeJS.Signals) {
  stopSignal = signal;
  console.error('MEDIA_DEPENDENCY_BACKFILL_INTERRUPTING');
}
process.once('SIGINT', () => interrupt('SIGINT'));
process.once('SIGTERM', () => interrupt('SIGTERM'));
function checkStop() {
  if (stopSignal || connectionFailed) throw new Error('MEDIA_DEPENDENCY_BACKFILL_INTERRUPTED');
}
function note(source: Detail['source'], id: string, code: string) {
  // Every caller supplies a typed database UUID, never a source snapshot or filename.
  if (report.details.length < 100) report.details.push({ source, id, code });
  else report.omitted_details++;
}
function problem(source: 'intent' | 'job', id: string, code: string) {
  if (code.includes('CONFLICT')) report.conflict++;
  else if (code.includes('FILE') || code === 'LIBRARY_DEPENDENCY_INVALID') report.invalid_file++;
  else report.invalid_source++;
  note(source, id, code);
}
function knownProblem(error: unknown): string | undefined {
  const code = error instanceof Error ? error.message : '';
  if (
    [
      'LIBRARY_REFERENCE_CONFLICT',
      'LIBRARY_ASSET_NOT_FOUND',
      'LIBRARY_DEPENDENCY_CONFLICT',
      'LIBRARY_DEPENDENCY_INVALID',
      'LIBRARY_DEPENDENCY_SOURCE_INVALID',
      'LIBRARY_DEPENDENCY_FILE_INVALID',
    ].includes(code)
  )
    return code;
}
async function assetsFor(client: PoolClient, ids: string[]) {
  return new Map(
    (
      await client.query<Asset>(
        'SELECT id,owner_id,state,raw_key,size_bytes,source_etag,filename,content_type,asset_kind FROM mio_assets' +
          ' WHERE id=ANY($1::uuid[]) ORDER BY id' +
          (apply ? ' FOR UPDATE' : ''),
        [ids],
      )
    ).rows.map((asset) => [asset.id, asset]),
  );
}

async function reconcileIntent(client: PoolClient, row: Intent) {
  if (row.job_id !== null || row.error_code !== null)
    return { refs: 0, deps: 0, coveredRefs: 0, coveredDeps: 0 };
  report.pending_intents++;
  const prior = (
    await client.query<{ asset_id: string }>(
      `SELECT asset_id FROM mio_library_references WHERE owner_id=$1
     AND consumer_kind='asset-derivative-intent' AND resource_id=$2 AND position_key=$3`,
      [row.owner_id, row.asset_id, row.profile],
    )
  ).rows[0];
  if (!prior) report.missing_reference++;
  const asset = (await assetsFor(client, [row.asset_id])).get(row.asset_id);
  if (row.profile !== 'ordinary' || !validVideo(asset, row.owner_id)) {
    problem('intent', row.asset_id, 'SOURCE_INVALID');
    return;
  }
  if (prior && prior.asset_id !== row.asset_id) {
    problem('intent', row.asset_id, 'LIBRARY_REFERENCE_CONFLICT');
    return;
  }
  checkStop();
  if (apply && !prior)
    await bindLibraryReference(client, {
      ownerId: row.owner_id,
      assetId: row.asset_id,
      consumerKind: 'asset-derivative-intent',
      resourceId: row.asset_id,
      positionKey: 'ordinary',
    });
  return {
    refs: apply && !prior ? 1 : 0,
    deps: 0,
    coveredRefs: apply || prior ? 1 : 0,
    coveredDeps: 0,
  };
}

async function reconcileJob(client: PoolClient, job: Job) {
  if (job.state !== 'succeeded' || job.operation !== 'video.derivatives') return;
  report.derivative_jobs++;
  const source = sourceSnapshot(job);
  if (!source) {
    problem('job', job.id, 'SOURCE_SNAPSHOT_INVALID');
    return;
  }
  const files = (
    await client.query<File>(
      'SELECT asset_id,name,role,object_key,size_bytes,etag,sha256,content_type,ordinal FROM mio_media_files' +
        ' WHERE job_id=$1 ORDER BY ordinal,name LIMIT 4097' +
        (apply ? ' FOR SHARE' : ''),
      [job.id],
    )
  ).rows;
  report.files += files.length;
  if (!files.length || files.length > MEDIA_MAX_FILES || !validFiles(job, files, true)) {
    problem('job', job.id, 'FILES_INVALID_OR_INCOMPLETE');
    return;
  }
  const assets = await assetsFor(client, [source.assetId, ...files.map((file) => file.asset_id)]);
  if (!matchesSource(assets.get(source.assetId), job.owner_id, source)) {
    problem('job', job.id, 'SOURCE_INVALID');
    return;
  }
  if (
    files.some(
      (file) =>
        file.asset_id === source.assetId ||
        !matchesFile(assets.get(file.asset_id), job.owner_id, file),
    )
  ) {
    problem('job', job.id, 'FILE_INVALID');
    return;
  }
  const prior = (
    await client.query<{ position_key: string; source_asset_id: string; asset_id: string }>(
      `SELECT position_key,source_asset_id,asset_id FROM mio_library_media_dependencies
     WHERE owner_id=$1 AND media_job_id=$2 AND position_key=ANY($3::text[])` +
        (apply ? ' FOR SHARE' : ''),
      [job.owner_id, job.id, files.map((file) => file.name)],
    )
  ).rows;
  const byName = new Map(prior.map((dep) => [dep.position_key, dep]));
  let missing = 0,
    conflicts = 0;
  for (const file of files) {
    const dep = byName.get(file.name);
    if (!dep) missing++;
    else if (dep.asset_id !== file.asset_id || dep.source_asset_id !== source.assetId) conflicts++;
  }
  report.missing_dependency += missing;
  if (conflicts) {
    report.conflict += conflicts;
    note('job', job.id, 'LIBRARY_DEPENDENCY_CONFLICT');
    return;
  }
  checkStop();
  if (apply && missing > 0)
    await bindMediaDerivatives(
      client,
      job.owner_id,
      job.id,
      source,
      files.map((file) => ({
        assetId: file.asset_id,
        name: file.name,
        key: file.object_key,
        sizeBytes: Number(file.size_bytes),
        etag: file.etag,
        contentType: file.content_type,
      })),
    );
  return {
    refs: 0,
    deps: apply ? missing : 0,
    coveredRefs: 0,
    coveredDeps: apply ? files.length : files.length - missing,
  };
}

async function position(client: PoolClient, kind: 'intent' | 'job', id: string, profile?: string) {
  checkStop();
  await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
  try {
    let counts;
    if (kind === 'intent') {
      const row = (
        await client.query<Intent>(
          'SELECT asset_id,owner_id,profile,job_id,error_code FROM mio_asset_derivative_intents' +
            ' WHERE asset_id=$1 AND profile=$2' +
            (apply ? ' FOR UPDATE' : ''),
          [id, profile],
        )
      ).rows[0];
      checkStop();
      if (row) counts = await reconcileIntent(client, row);
    } else {
      const job = (
        await client.query<Job>(
          'SELECT id,owner_id,attempt_id,command_id,attempt,operation,state,profile,inputs,parameters' +
            ' FROM mio_media_jobs WHERE id=$1' +
            (apply ? ' FOR UPDATE' : ''),
          [id],
        )
      ).rows[0];
      checkStop();
      if (job) counts = await reconcileJob(client, job);
    }
    // Finish an in-flight position on a signal, then stop before the next one.
    // Never lose an acknowledged commit from the report or compensate by deleting.
    await client.query('COMMIT');
    if (counts) {
      report.bound_refs += counts.refs;
      report.bound_deps += counts.deps;
      report.covered_refs += counts.coveredRefs;
      report.covered_deps += counts.coveredDeps;
    }
  } catch (error) {
    const code = knownProblem(error);
    if (!code) throw error;
    await client.query('ROLLBACK');
    problem(kind, id, code);
  }
}

async function scanPositions(client: PoolClient) {
  let intentCursor: { asset_id: string; profile: string } | null = null;
  for (;;) {
    checkStop();
    await client.query('BEGIN READ ONLY');
    const page: QueryResult<{ asset_id: string; profile: string }> = await client.query(
      'SELECT asset_id,profile FROM mio_asset_derivative_intents WHERE job_id IS NULL AND error_code IS NULL' +
        (intentCursor ? ' AND (asset_id,profile)>($1::uuid,$2::text)' : '') +
        ' ORDER BY asset_id,profile LIMIT 100',
      intentCursor ? [intentCursor.asset_id, intentCursor.profile] : [],
    );
    await client.query('COMMIT');
    for (const item of page.rows) {
      intentCursor = item;
      await position(client, 'intent', item.asset_id, item.profile);
    }
    if (page.rows.length < 100) break;
  }
  phase = 'derivative-jobs';
  let cursor: string | null = null;
  for (;;) {
    checkStop();
    await client.query('BEGIN READ ONLY');
    const page: QueryResult<{ id: string }> = await client.query(
      "SELECT id FROM mio_media_jobs WHERE state='succeeded' AND operation='video.derivatives'" +
        (cursor ? ' AND id>$1::uuid' : '') +
        ' ORDER BY id LIMIT 100',
      cursor ? [cursor] : [],
    );
    await client.query('COMMIT');
    for (const item of page.rows) {
      cursor = item.id;
      await position(client, 'job', item.id);
    }
    if (page.rows.length < 100) return;
  }
}

async function scanReferences(client: PoolClient) {
  let cursor: string | null = null;
  for (;;) {
    checkStop();
    await client.query('BEGIN READ ONLY');
    const page: QueryResult<{
      id: string;
      identity: boolean;
      known: boolean;
      owned: boolean;
      current: boolean;
    }> = await client.query(
      `SELECT r.id,(r.resource_id=r.asset_id::text AND r.position_key='ordinary') AS identity,
       (i.asset_id IS NOT NULL) AS known,(i.owner_id=r.owner_id) IS TRUE AS owned,
       (i.owner_id=r.owner_id AND i.job_id IS NULL AND i.error_code IS NULL) IS TRUE AS current
       FROM mio_library_references r LEFT JOIN mio_asset_derivative_intents i
         ON i.asset_id=r.asset_id AND i.profile=r.position_key
       WHERE r.consumer_kind='asset-derivative-intent'` +
        (cursor ? ' AND r.id>$1::uuid' : '') +
        ' ORDER BY r.id LIMIT 100',
      cursor ? [cursor] : [],
    );
    for (const row of page.rows) {
      checkStop();
      cursor = row.id;
      report.references_scanned++;
      if (!row.identity) {
        report.invalid_reference++;
        note('reference', row.id, 'REFERENCE_IDENTITY_INVALID');
      } else if (!row.known) {
        report.retained_unknown_reference++;
        note('reference', row.id, 'UNKNOWN_HOLD_RETAINED');
      } else if (!row.owned) {
        report.mismatched_reference++;
        note('reference', row.id, 'MISMATCHED_HOLD_RETAINED');
      } else if (!row.current) {
        report.retained_noncurrent_reference++;
        note('reference', row.id, 'NONCURRENT_HOLD_RETAINED');
      }
    }
    await client.query('COMMIT');
    if (page.rows.length < 100) return;
  }
}

async function scanDependencies(client: PoolClient) {
  let cursor: string | null = null;
  for (;;) {
    checkStop();
    await client.query('BEGIN READ ONLY');
    const page: QueryResult<{
      id: string;
      owner_id: string;
      source_asset_id: string;
      job: Job | null;
      file: File | null;
      parent: Asset | null;
      child: Asset | null;
    }> = await client.query(
      `SELECT d.id,d.owner_id,d.source_asset_id,
       CASE WHEN j.id IS NULL THEN NULL ELSE row_to_json(j) END AS job,row_to_json(f) AS file,
       row_to_json(a) AS parent,row_to_json(b) AS child
       FROM mio_library_media_dependencies d LEFT JOIN
         (SELECT id,owner_id,attempt_id,command_id,attempt,operation,state,profile,inputs,parameters
          FROM mio_media_jobs) j ON j.id=d.media_job_id
       LEFT JOIN mio_media_files f ON f.job_id=d.media_job_id AND f.name=d.position_key AND f.asset_id=d.asset_id
       LEFT JOIN mio_assets a ON a.id=d.source_asset_id LEFT JOIN mio_assets b ON b.id=d.asset_id` +
        (cursor ? ' WHERE d.id>$1::uuid' : '') +
        ' ORDER BY d.id LIMIT 100',
      cursor ? [cursor] : [],
    );
    for (const row of page.rows) {
      checkStop();
      cursor = row.id;
      report.dependencies_scanned++;
      if (!row.job) {
        report.retained_unknown_dependency++;
        note('dependency', row.id, 'UNKNOWN_DEPENDENCY_RETAINED');
      } else if (row.job.operation !== 'video.derivatives' || row.job.state !== 'succeeded') {
        report.retained_noncurrent_dependency++;
        note('dependency', row.id, 'NONCURRENT_DEPENDENCY_RETAINED');
      } else {
        const source = sourceSnapshot(row.job);
        if (
          !source ||
          row.owner_id !== row.job.owner_id ||
          source.assetId !== row.source_asset_id ||
          !matchesSource(row.parent ?? undefined, row.owner_id, source) ||
          !row.file ||
          !validFiles(row.job, [row.file], false) ||
          !matchesFile(row.child ?? undefined, row.owner_id, row.file)
        ) {
          report.mismatched_dependency++;
          note('dependency', row.id, 'MISMATCHED_DEPENDENCY_RETAINED');
        }
      }
    }
    await client.query('COMMIT');
    if (page.rows.length < 100) return;
  }
}

let pool: Pool | undefined;
let client: PoolClient | undefined;
let phase = 'arguments';
let failure: unknown;
try {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== '--apply'))
    throw new Error('MEDIA_DEPENDENCY_BACKFILL_USAGE');
  phase = 'config';
  const databaseURL = readAssetDatabaseURL();
  if (!databaseURL) throw new Error('MEDIA_DEPENDENCY_BACKFILL_CONFIG');
  pool = new Pool({
    connectionString: databaseURL,
    max: 1,
    connectionTimeoutMillis: 5000,
    lock_timeout: 5000,
    statement_timeout: 15000,
    query_timeout: 20000,
  });
  const disconnected = () => {
    connectionFailed = true;
  };
  pool.on('error', disconnected);
  pool.on('connect', (connected) => connected.on('error', disconnected));
  client = await pool.connect();
  checkStop();
  phase = 'schema';
  await client.query('BEGIN READ ONLY');
  await checkAssetSchema(client);
  await checkComputeSchema(client);
  await checkAssetLibrarySchema(client);
  await client.query('COMMIT');
  phase = 'pending-intents';
  await scanPositions(client);
  phase = 'references';
  await scanReferences(client);
  phase = 'dependencies';
  await scanDependencies(client);
  checkStop();
} catch (error) {
  failure = error;
} finally {
  // Destroying the sole client rolls back any failed or interrupted position.
  client?.release(true);
  try {
    await pool?.end();
  } catch {
    report.cleanup_failures++;
    failure ??= new Error('MEDIA_DEPENDENCY_BACKFILL_CLEANUP');
  }
}
const incomplete =
  failure !== undefined ||
  stopSignal !== null ||
  connectionFailed ||
  report.covered_refs < report.pending_intents ||
  report.covered_deps < report.files ||
  report.invalid_source +
    report.invalid_file +
    report.conflict +
    report.invalid_reference +
    report.retained_unknown_reference +
    report.retained_noncurrent_reference +
    report.mismatched_reference +
    report.retained_unknown_dependency +
    report.retained_noncurrent_dependency +
    report.mismatched_dependency >
    0;
const rawCode = (failure as { code?: unknown } | null)?.code;
const errorCode = typeof rawCode === 'string' && /^[0-9A-Z]{5}$/.test(rawCode) ? rawCode : null;
if (incomplete) {
  process.exitCode = 2;
  console.error(
    failure !== undefined || stopSignal || connectionFailed
      ? 'MEDIA_DEPENDENCY_BACKFILL_FAILED'
      : 'MEDIA_DEPENDENCY_BACKFILL_GAPS',
  );
}
console.log(
  JSON.stringify({
    mode: apply ? 'apply' : 'preview',
    status: incomplete ? 'incomplete' : 'observed',
    // observed describes this traversal only; it does not attest production readiness.
    phase: incomplete ? phase : 'done',
    errorCode,
    signal: stopSignal,
    ...report,
  }),
);
