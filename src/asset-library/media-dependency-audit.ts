import { Pool } from 'pg';
import type { PoolClient, QueryResultRow } from 'pg';
import { MEDIA_MAX_FILES } from '@mio/compute-contracts';
import { sha256Utf8 } from '@mio/foundation/hash';
import {
  isMediaDependencyVideo,
  readMediaDependencySource,
  matchesMediaDependencySource,
  matchesMediaDependencyFile,
  validateMediaDependencyFiles,
} from './media-dependency-snapshot.ts';
import type {
  MediaDependencyJob,
  MediaDependencyFile,
  MediaDependencyAsset,
} from './media-dependency-snapshot.ts';

type Source = 'intent' | 'job' | 'file' | 'reference' | 'dependency';
export interface MediaDependencyAuditObservation {
  source: Source;
  sourceKey: string;
  sourceAssetId: string | null;
  assetId: string | null;
  issues: string[];
  retained: true;
  deletionEligible: false;
}
export interface MediaDependencyAuditPage {
  type: 'media-dependency-positions';
  snapshotAt: string;
  items: MediaDependencyAuditObservation[];
}
interface Options {
  signal?: AbortSignal;
  onPage(page: MediaDependencyAuditPage): Promise<void>;
}
type Intent = {
  asset_id: string;
  owner_id: string;
  profile: string;
  job_id: string | null;
  error_code: string | null;
};
const jobColumns =
  'id,owner_id,attempt_id,command_id,attempt,operation,state,profile,inputs,parameters';
const fileColumns =
  'asset_id,name,role,object_key,size_bytes::text AS size_bytes,etag,sha256,content_type,ordinal';
const assetColumns =
  'id,owner_id,state,raw_key,size_bytes::text AS size_bytes,source_etag,filename,content_type,asset_kind';

function observation(
  source: Source,
  identity: unknown[],
  sourceAssetId: string | null,
  assetId: string | null,
  issues: string[],
): MediaDependencyAuditObservation {
  return {
    source,
    sourceKey: sha256Utf8(JSON.stringify(identity)),
    sourceAssetId,
    assetId,
    issues,
    retained: true,
    deletionEligible: false,
  };
}

/** Reconcile original media snapshots and stored positions without changing either authority. */
export async function auditMediaDependencies(databaseURL: string, options: Options) {
  const report = {
    type: 'summary' as const,
    mode: 'read-only' as const,
    scope: 'media-dependencies' as const,
    status: 'failed' as 'complete' | 'failed' | 'interrupted',
    phase: 'schema' as 'schema' | 'intents' | 'jobs' | 'references' | 'dependencies' | 'complete',
    snapshotAt: null as string | null,
    positions: 0,
    sourceCounts: { intent: 0, job: 0, file: 0, reference: 0, dependency: 0 },
    issues: 0,
    poolClosed: false,
    gcEnabled: false as const,
    deletionEligible: false as const,
    metadataOnly: true as const,
    unobservedSources: [
      'cos-object-bytes',
      'media-playlist-contents',
      'external-auth',
      'external-provider-audio',
      'native-conversation-logs',
      'drama-domain',
      'personal-folder-recycle',
    ],
    errorCode: null as string | null,
  };
  const url = new URL(databaseURL);
  if (!['postgres:', 'postgresql:'].includes(url.protocol))
    throw new Error('REFERENCE_AUDIT_CONFIG_REQUIRED');
  url.searchParams.set(
    'options',
    (url.searchParams.get('options') ?? '') + ' -c default_transaction_read_only=on',
  );
  const pool = new Pool({
    connectionString: url.href,
    max: 1,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
    query_timeout: 12000,
    idle_in_transaction_session_timeout: 10000,
  });
  let client: PoolClient | undefined,
    connectionFailed = false;
  const failed = () => {
    connectionFailed = true;
  };
  const check = () => {
    options.signal?.throwIfAborted();
    if (connectionFailed) throw new Error('MEDIA_DEPENDENCY_AUDIT_DATABASE_FAILED');
  };
  pool.on('error', failed);
  try {
    check();
    client = await pool.connect();
    client.on('error', failed);
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const required = [
      'mio_assets',
      'mio_library_references',
      'mio_library_media_dependencies',
      'mio_asset_derivative_intents',
      'mio_media_jobs',
      'mio_media_files',
    ];
    const tables = await client.query<{ present: boolean }>(
      'SELECT to_regclass(name) IS NOT NULL AS present FROM unnest($1::text[]) name',
      [required],
    );
    if (tables.rows.some((row) => !row.present))
      throw new Error('MEDIA_DEPENDENCY_AUDIT_SCHEMA_REQUIRED');
    for (const sql of [
      'SELECT ' + assetColumns + ' FROM mio_assets',
      'SELECT id,owner_id,asset_id,consumer_kind,resource_id,position_key FROM mio_library_references',
      'SELECT id,owner_id,source_asset_id,asset_id,media_job_id,position_key FROM mio_library_media_dependencies',
      'SELECT asset_id,owner_id,profile,job_id,error_code FROM mio_asset_derivative_intents',
      'SELECT ' + jobColumns + ' FROM mio_media_jobs',
      'SELECT job_id,' + fileColumns + ' FROM mio_media_files',
    ])
      await client.query(sql + ' LIMIT 0');
    report.snapshotAt = (
      await client.query<{ at: Date }>('SELECT transaction_timestamp() AS at')
    ).rows[0]!.at.toISOString();
    const emit = async (items: MediaDependencyAuditObservation[]) => {
      for (let index = 0; index < items.length; index += 100) {
        check();
        const page = items.slice(index, index + 100);
        await options.onPage({
          type: 'media-dependency-positions',
          snapshotAt: report.snapshotAt!,
          items: page,
        });
        for (const item of page) {
          report.positions++;
          report.sourceCounts[item.source]++;
          report.issues += item.issues.length;
        }
        check();
      }
    };
    const assetsFor = async (ids: string[]) =>
      new Map(
        (
          await client!.query<MediaDependencyAsset>(
            'SELECT ' + assetColumns + ' FROM mio_assets WHERE id=ANY($1::uuid[]) ORDER BY id',
            [ids],
          )
        ).rows.map((asset) => [asset.id, asset]),
      );
    const scan = async <T extends QueryResultRow>(
      sql: string,
      consume: (row: T) => Promise<void>,
    ) => {
      await client!.query('DECLARE mio_media_dependency_audit NO SCROLL CURSOR FOR ' + sql);
      for (;;) {
        check();
        const rows = await client!.query<T>('FETCH FORWARD 100 FROM mio_media_dependency_audit');
        check();
        if (!rows.rows.length) break;
        for (const row of rows.rows) {
          check();
          await consume(row);
        }
      }
      await client!.query('CLOSE mio_media_dependency_audit');
    };
    report.phase = 'intents';
    await scan<Intent>(
      'SELECT asset_id,owner_id,profile,job_id,error_code FROM mio_asset_derivative_intents WHERE job_id IS NULL AND error_code IS NULL ORDER BY asset_id,profile',
      async (row) => {
        const assets = await assetsFor([row.asset_id]);
        const held = (
          await client!.query<{ asset_id: string }>(
            "SELECT asset_id FROM mio_library_references WHERE owner_id=$1 AND consumer_kind='asset-derivative-intent' AND resource_id=$2 AND position_key=$3",
            [row.owner_id, row.asset_id, row.profile],
          )
        ).rows;
        const issues: string[] = [];
        if (
          row.profile !== 'ordinary' ||
          !isMediaDependencyVideo(assets.get(row.asset_id), row.owner_id)
        )
          issues.push('SOURCE_INVALID');
        if (!held.length) issues.push('REFERENCE_MISSING');
        else if (held.length !== 1 || held[0]!.asset_id !== row.asset_id)
          issues.push('REFERENCE_CONFLICT');
        await emit([
          observation(
            'intent',
            ['asset-derivative-intent', row.owner_id, row.asset_id, row.profile],
            row.asset_id,
            row.asset_id,
            issues,
          ),
        ]);
      },
    );
    report.phase = 'jobs';
    await scan<MediaDependencyJob>(
      'SELECT ' +
        jobColumns +
        " FROM mio_media_jobs WHERE state='succeeded' AND operation='video.derivatives' ORDER BY id",
      async (job) => {
        const source = readMediaDependencySource(job);
        const head = observation('job', ['media-job', job.id], source?.assetId ?? null, null, []);
        if (!source) {
          head.issues.push('SOURCE_INVALID');
          await emit([head]);
          return;
        }
        const files = (
          await client!.query<MediaDependencyFile>(
            'SELECT ' +
              fileColumns +
              ' FROM mio_media_files WHERE job_id=$1 ORDER BY ordinal,name LIMIT ' +
              (MEDIA_MAX_FILES + 1),
            [job.id],
          )
        ).rows;
        if (
          !files.length ||
          files.length > MEDIA_MAX_FILES ||
          !validateMediaDependencyFiles(job, files, true)
        ) {
          head.issues.push('FILES_INVALID_OR_INCOMPLETE');
          await emit([head]);
          return;
        }
        const assets = await assetsFor([source.assetId, ...files.map((file) => file.asset_id)]);
        if (!matchesMediaDependencySource(assets.get(source.assetId), job.owner_id, source)) {
          head.issues.push('SOURCE_INVALID');
          await emit([head]);
          return;
        }
        const prior = (
          await client!.query<{ source_asset_id: string; asset_id: string; position_key: string }>(
            'SELECT source_asset_id,asset_id,position_key FROM mio_library_media_dependencies WHERE owner_id=$1 AND media_job_id=$2 AND position_key=ANY($3::text[])',
            [job.owner_id, job.id, files.map((file) => file.name)],
          )
        ).rows;
        const byName = new Map<string, typeof prior>();
        for (const row of prior) {
          const found = byName.get(row.position_key);
          if (found) found.push(row);
          else byName.set(row.position_key, [row]);
        }
        const observed = files.map((file) => {
          const issues: string[] = [];
          if (
            file.asset_id === source.assetId ||
            !matchesMediaDependencyFile(assets.get(file.asset_id), job.owner_id, file)
          )
            issues.push('FILE_INVALID');
          const bound = byName.get(file.name);
          if (!bound?.length) issues.push('DEPENDENCY_MISSING');
          else if (
            bound.length !== 1 ||
            bound[0]!.source_asset_id !== source.assetId ||
            bound[0]!.asset_id !== file.asset_id
          )
            issues.push('DEPENDENCY_CONFLICT');
          return observation(
            'file',
            ['media-dependency', job.owner_id, job.id, file.name],
            source.assetId,
            file.asset_id,
            issues,
          );
        });
        await emit([head, ...observed]);
      },
    );
    report.phase = 'references';
    await scan<{
      id: string;
      asset_id: string;
      identity: boolean;
      known: boolean;
      owned: boolean;
      current: boolean;
    }>(
      `SELECT r.id,r.asset_id,(r.resource_id=r.asset_id::text AND r.position_key='ordinary') AS identity,
        (i.asset_id IS NOT NULL) AS known,(i.owner_id=r.owner_id) IS TRUE AS owned,
        (i.job_id IS NULL AND i.error_code IS NULL) AS current
       FROM mio_library_references r LEFT JOIN mio_asset_derivative_intents i
        ON i.asset_id=r.asset_id AND i.profile=r.position_key
       WHERE r.consumer_kind='asset-derivative-intent' ORDER BY r.id`,
      async (row) => {
        const issues = !row.identity
          ? ['REFERENCE_IDENTITY_INVALID']
          : !row.known
            ? ['UNKNOWN_HOLD_RETAINED']
            : !row.owned
              ? ['MISMATCHED_HOLD_RETAINED']
              : !row.current
                ? ['NONCURRENT_HOLD_RETAINED']
                : [];
        await emit([
          observation('reference', ['reference', row.id], row.asset_id, row.asset_id, issues),
        ]);
      },
    );
    report.phase = 'dependencies';
    await scan<{
      id: string;
      owner_id: string;
      source_asset_id: string;
      asset_id: string;
      job: MediaDependencyJob | null;
      file: MediaDependencyFile | null;
      parent: MediaDependencyAsset | null;
      child: MediaDependencyAsset | null;
    }>(
      `SELECT d.id,d.owner_id,d.source_asset_id,d.asset_id,
        CASE WHEN j.id IS NULL THEN NULL ELSE row_to_json(j) END AS job,
        row_to_json(f) AS file,row_to_json(p) AS parent,row_to_json(c) AS child
       FROM mio_library_media_dependencies d
       LEFT JOIN (SELECT ${jobColumns} FROM mio_media_jobs) j ON j.id=d.media_job_id
       LEFT JOIN (SELECT job_id,${fileColumns} FROM mio_media_files) f
        ON f.job_id=d.media_job_id AND f.name=d.position_key AND f.asset_id=d.asset_id
       LEFT JOIN (SELECT ${assetColumns} FROM mio_assets) p ON p.id=d.source_asset_id
       LEFT JOIN (SELECT ${assetColumns} FROM mio_assets) c ON c.id=d.asset_id ORDER BY d.id`,
      async (row) => {
        const issues: string[] = [];
        if (!row.job) issues.push('UNKNOWN_DEPENDENCY_RETAINED');
        else if (row.job.operation !== 'video.derivatives' || row.job.state !== 'succeeded')
          issues.push('NONCURRENT_DEPENDENCY_RETAINED');
        else {
          const source = readMediaDependencySource(row.job);
          if (
            !source ||
            row.owner_id !== row.job.owner_id ||
            source.assetId !== row.source_asset_id ||
            row.source_asset_id === row.asset_id ||
            !matchesMediaDependencySource(row.parent ?? undefined, row.owner_id, source) ||
            !row.file ||
            row.file.asset_id !== row.asset_id ||
            !validateMediaDependencyFiles(row.job, [row.file], false) ||
            !matchesMediaDependencyFile(row.child ?? undefined, row.owner_id, row.file)
          )
            issues.push('MISMATCHED_DEPENDENCY_RETAINED');
        }
        await emit([
          observation(
            'dependency',
            ['dependency', row.id],
            row.source_asset_id,
            row.asset_id,
            issues,
          ),
        ]);
      },
    );
    check();
    await client.query('COMMIT');
    check();
    report.status = 'complete';
    report.phase = 'complete';
  } catch (error) {
    report.status = options.signal?.aborted ? 'interrupted' : 'failed';
    report.errorCode =
      error instanceof Error && error.message === 'MEDIA_DEPENDENCY_AUDIT_SCHEMA_REQUIRED'
        ? 'MEDIA_DEPENDENCY_AUDIT_SCHEMA_REQUIRED'
        : report.status === 'interrupted'
          ? 'MEDIA_DEPENDENCY_AUDIT_INTERRUPTED'
          : 'MEDIA_DEPENDENCY_AUDIT_FAILED';
    await client?.query('ROLLBACK').catch(() => {});
  } finally {
    client?.release(connectionFailed);
    client?.off('error', failed);
    await pool.end().then(
      () => {
        report.poolClosed = true;
      },
      () => {
        report.status = 'failed';
        report.errorCode = 'MEDIA_DEPENDENCY_AUDIT_CLOSE_FAILED';
      },
    );
  }
  return report;
}
