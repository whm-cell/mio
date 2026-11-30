import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { referenceAuditChecks, referenceAuditSources } from './reference-audit-sources.ts';

export interface DependencyAuditAsset {
  assetId: string;
  directPositions: string;
  storedReferences: string;
  invalidRootOwners: string;
  incomingDependencies: string;
  outgoingDependencies: string;
  invalidDependencies: string;
  protectedByObservedRoots: boolean;
  deletionEligible: false;
}
export interface DependencyAuditPage {
  type: 'dependency-assets';
  snapshotAt: string;
  items: DependencyAuditAsset[];
}
interface Options {
  signal?: AbortSignal;
  onPage(page: DependencyAuditPage): Promise<void>;
}
type Statistics = {
  dependencyEdges: string;
  invalidDependencyEdges: string;
  unresolvedRootPositions: string;
};
type Row = Omit<DependencyAuditAsset, 'assetId' | 'deletionEligible'> & {
  assetId: string | null;
  statistics: Statistics;
};

function closureSQL(available: Set<string>) {
  const positions = referenceAuditSources
    .filter((source) => source.tables.every((table) => available.has(table)))
    .map((source) => 'SELECT asset_id,owner_id FROM (' + source.sql + ') source')
    .join(' UNION ALL ');
  // UNION tracks unique reachable asset IDs. Edges and rootless cycles never seed a hold.
  return `WITH RECURSIVE positions AS MATERIALIZED (
    ${positions || 'SELECT NULL::uuid AS asset_id,NULL::text AS owner_id WHERE false'}
  ), roots AS MATERIALIZED (
    SELECT asset_id,owner_id,true AS direct FROM positions UNION ALL
    SELECT asset_id,owner_id,false FROM mio_library_references
  ), root_counts AS (
    SELECT r.asset_id,
      (count(*) FILTER(WHERE r.direct))::text AS direct,
      (count(*) FILTER(WHERE NOT r.direct))::text AS stored,
      (count(*) FILTER(WHERE r.owner_id IS DISTINCT FROM a.owner_id))::text AS invalid_owner
    FROM roots r JOIN mio_assets a ON a.id=r.asset_id GROUP BY r.asset_id
  ), edges AS MATERIALIZED (
    SELECT d.source_asset_id,d.asset_id,
      coalesce(d.source_asset_id<>d.asset_id AND p.owner_id=d.owner_id AND c.owner_id=d.owner_id
        AND p.state='ready' AND c.state='ready' AND p.raw_key<>'' AND c.raw_key<>''
        AND c.asset_kind='derived',false) AS valid
    FROM mio_library_media_dependencies d
      LEFT JOIN mio_assets p ON p.id=d.source_asset_id LEFT JOIN mio_assets c ON c.id=d.asset_id
  ), reachable(asset_id) AS (
    SELECT r.asset_id FROM root_counts r JOIN mio_assets a ON a.id=r.asset_id WHERE a.state='ready'
    UNION
    SELECT e.asset_id FROM edges e JOIN reachable r ON r.asset_id=e.source_asset_id WHERE e.valid
  ), incidents AS (
    SELECT source_asset_id AS asset_id,0::bigint AS incoming,count(*) AS outgoing,
      count(*) FILTER(WHERE NOT valid) AS invalid FROM edges GROUP BY source_asset_id
    UNION ALL
    SELECT asset_id,count(*),0::bigint,count(*) FILTER(WHERE NOT valid) FROM edges GROUP BY asset_id
  ), edge_counts AS (
    SELECT asset_id,sum(incoming)::text AS incoming,sum(outgoing)::text AS outgoing,
      sum(invalid)::text AS invalid FROM incidents GROUP BY asset_id
  ), statistics AS (
    SELECT jsonb_build_object(
      'dependencyEdges',count(*)::text,
      'invalidDependencyEdges',(count(*) FILTER(WHERE NOT valid))::text,
      'unresolvedRootPositions',(
        SELECT count(*)::text FROM roots r LEFT JOIN mio_assets a ON a.id=r.asset_id
        WHERE a.id IS NULL OR a.state<>'ready' OR a.raw_key IS NULL OR a.raw_key=''
      )) AS value FROM edges
  )
  SELECT a.id AS "assetId",coalesce(rc.direct,'0') AS "directPositions",
    coalesce(rc.stored,'0') AS "storedReferences",coalesce(rc.invalid_owner,'0') AS "invalidRootOwners",
    coalesce(ec.incoming,'0') AS "incomingDependencies",coalesce(ec.outgoing,'0') AS "outgoingDependencies",
    coalesce(ec.invalid,'0') AS "invalidDependencies",
    r.asset_id IS NOT NULL AS "protectedByObservedRoots",s.value AS statistics
  FROM statistics s LEFT JOIN mio_assets a ON a.state='ready'
    LEFT JOIN root_counts rc ON rc.asset_id=a.id LEFT JOIN edge_counts ec ON ec.asset_id=a.id
    LEFT JOIN reachable r ON r.asset_id=a.id ORDER BY a.id`;
}

/** Observe stored dependency reachability; this is neither media proof nor a deletion grant. */
export async function auditAssetDependencies(databaseURL: string, options: Options) {
  const report = {
    type: 'summary' as const,
    mode: 'read-only' as const,
    scope: 'dependencies' as const,
    status: 'failed' as 'complete' | 'failed' | 'interrupted',
    snapshotAt: null as string | null,
    assets: 0,
    pages: 0,
    protectedAssets: 0,
    dependencyEdges: '0',
    invalidDependencyEdges: '0',
    unresolvedRootPositions: '0',
    poolClosed: false,
    gcEnabled: false as const,
    deletionEligible: false as const,
    dependencyAuthorityVerified: false as const,
    observedSources: [] as string[],
    unobservedSources: [] as string[],
    sourceIssues: {} as Record<string, string>,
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
    if (connectionFailed) throw new Error('REFERENCE_AUDIT_DATABASE_FAILED');
  };
  pool.on('error', failed);
  try {
    check();
    client = await pool.connect();
    client.on('error', failed);
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const names = [
      ...new Set([
        'mio_assets',
        'mio_library_references',
        'mio_library_media_dependencies',
        ...referenceAuditSources.flatMap((source) => [...source.tables]),
      ]),
    ];
    const tables = await client.query<{ name: string; present: boolean }>(
      'SELECT name,to_regclass(name) IS NOT NULL AS present FROM unnest($1::text[]) name',
      [names],
    );
    const available = new Set(tables.rows.filter((row) => row.present).map((row) => row.name));
    if (
      ['mio_assets', 'mio_library_references', 'mio_library_media_dependencies'].some(
        (name) => !available.has(name),
      )
    )
      throw new Error('REFERENCE_AUDIT_SCHEMA_REQUIRED');
    // Required edge columns and endpoint identity must fail before an empty graph can be reported.
    await client.query('SELECT id,owner_id,state,raw_key,asset_kind FROM mio_assets LIMIT 0');
    await client.query('SELECT asset_id,owner_id FROM mio_library_references LIMIT 0');
    await client.query(
      'SELECT source_asset_id,asset_id,owner_id FROM mio_library_media_dependencies LIMIT 0',
    );
    report.observedSources = referenceAuditSources
      .filter((source) => source.tables.every((table) => available.has(table)))
      .map((source) => source.name);
    report.unobservedSources = [
      ...referenceAuditSources
        .filter((source) => source.tables.some((table) => !available.has(table)))
        .map((source) => source.name),
      'external-auth',
      'external-provider-audio',
      'native-conversation-logs',
      'drama-domain',
      'personal-folder-recycle',
      'media-dependency-source-authority',
    ];
    report.snapshotAt = (
      await client.query<{ at: Date }>('SELECT transaction_timestamp() AS at')
    ).rows[0]!.at.toISOString();
    for (const source of referenceAuditChecks)
      if (available.has(source.table)) {
        check();
        report.sourceIssues[source.name] = (
          await client.query<{ n: string }>(source.sql)
        ).rows[0]!.n;
      }
    await client.query(
      'DECLARE mio_dependency_audit NO SCROLL CURSOR FOR ' + closureSQL(available),
    );
    for (;;) {
      check();
      const rows = await client.query<Row>('FETCH FORWARD 100 FROM mio_dependency_audit');
      check();
      if (!rows.rows.length) break;
      const statistics = rows.rows[0]!.statistics;
      report.dependencyEdges = statistics.dependencyEdges;
      report.invalidDependencyEdges = statistics.invalidDependencyEdges;
      report.unresolvedRootPositions = statistics.unresolvedRootPositions;
      const items: DependencyAuditAsset[] = rows.rows.flatMap((row) =>
        row.assetId === null
          ? []
          : [
              {
                assetId: row.assetId,
                directPositions: row.directPositions,
                storedReferences: row.storedReferences,
                invalidRootOwners: row.invalidRootOwners,
                incomingDependencies: row.incomingDependencies,
                outgoingDependencies: row.outgoingDependencies,
                invalidDependencies: row.invalidDependencies,
                protectedByObservedRoots: row.protectedByObservedRoots,
                deletionEligible: false as const,
              },
            ],
      );
      if (!items.length) continue;
      await options.onPage({ type: 'dependency-assets', snapshotAt: report.snapshotAt, items });
      report.assets += items.length;
      report.pages++;
      report.protectedAssets += items.filter((item) => item.protectedByObservedRoots).length;
      check();
    }
    await client.query('CLOSE mio_dependency_audit');
    await client.query('COMMIT');
    check();
    report.status = 'complete';
  } catch (error) {
    report.status = options.signal?.aborted ? 'interrupted' : 'failed';
    report.errorCode =
      error instanceof Error && error.message === 'REFERENCE_AUDIT_SCHEMA_REQUIRED'
        ? 'REFERENCE_AUDIT_SCHEMA_REQUIRED'
        : report.status === 'interrupted'
          ? 'REFERENCE_AUDIT_INTERRUPTED'
          : 'REFERENCE_AUDIT_FAILED';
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
        report.errorCode = 'REFERENCE_AUDIT_CLOSE_FAILED';
      },
    );
  }
  return report;
}
