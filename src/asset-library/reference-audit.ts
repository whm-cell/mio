import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { isUuidV4 } from '@mio/foundation/identifiers';
import {
  referenceAuditChecks,
  referenceAuditKinds,
  referenceAuditSources,
} from './reference-audit-sources.ts';
import type { ReferenceAuditCategory } from './reference-audit-sources.ts';

type Counts = Record<ReferenceAuditCategory, string>;
export interface ReferenceAuditAsset {
  assetId: string;
  holds: Counts;
  sources: Record<
    string,
    {
      observed: string;
      missingReference: string;
      conflictingReference: string;
      invalidOwner: string;
    }
  >;
  storedReferences: string;
  unknownReferences: string;
  unverifiedReferences: string;
  invalidReferenceOwners: string;
  dependencyEdges: string;
  registeredKeyPresent: boolean;
  deletionEligible: false;
}
export interface ReferenceAuditPage {
  type: 'assets';
  snapshotAt: string;
  items: ReferenceAuditAsset[];
}
interface Options {
  assetIds?: readonly string[];
  signal?: AbortSignal;
  onPage(page: ReferenceAuditPage): Promise<void>;
}

function auditSQL(available: Set<string>) {
  const sources = referenceAuditSources.filter((source) =>
    source.tables.every((table) => available.has(table)),
  );
  const expected = sources
    .map(
      (source) =>
        `SELECT '${source.name}'::text AS source,'${source.category}'::text AS category,s.* FROM (${source.sql}) s
          WHERE ($1::uuid[] IS NULL OR s.asset_id=ANY($1::uuid[]))`,
    )
    .join(' UNION ALL ');
  const knownKinds = Object.values(referenceAuditKinds)
    .flat()
    .map((kind) => `'${kind}'`)
    .join(',');
  const categories: ReferenceAuditCategory[] = [
    'history',
    'personal',
    'business',
    'canvas',
    'materials',
    'recycle',
    'tasks',
  ];
  const columns = categories
    .map((category) => {
      const kinds = referenceAuditKinds[category as keyof typeof referenceAuditKinds];
      const retained = kinds ? `+coalesce(r.${category},0)` : '';
      return `'${category}',(coalesce(o.${category},0)${retained})::text`;
    })
    .join(',');
  // Each source is aggregated once for the scan. Cursor pages do not rescan JSON job tables.
  return `WITH expected AS (${expected || `SELECT NULL::text AS source,NULL::text AS category,NULL::uuid AS asset_id,NULL::text AS owner_id,NULL::text AS kind,NULL::text AS resource_id,NULL::text AS position_key WHERE false`}),
    compared AS (
      SELECT e.*,a.owner_id AS asset_owner,r.asset_id AS held_asset
      FROM expected e JOIN mio_assets a ON a.id=e.asset_id
      LEFT JOIN mio_library_references r ON r.owner_id=e.owner_id AND r.consumer_kind=e.kind
        AND r.resource_id=e.resource_id AND r.position_key=e.position_key
    ), observed AS (
      SELECT asset_id,source,category,count(*) AS n,
        jsonb_build_object('observed',count(*)::text,
          'missingReference',(count(*) FILTER(WHERE kind IS NOT NULL AND held_asset IS NULL))::text,
          'conflictingReference',(count(*) FILTER(WHERE kind IS NOT NULL AND held_asset IS NOT NULL AND held_asset<>asset_id))::text,
          'invalidOwner',(count(*) FILTER(WHERE owner_id<>asset_owner))::text) AS details
      FROM compared GROUP BY asset_id,source,category
    ), positions AS (
      SELECT asset_id,jsonb_object_agg(source,details) AS sources,
        ${categories.map((category) => `sum(n) FILTER(WHERE category='${category}') AS ${category}`).join(',')}
      FROM observed GROUP BY asset_id
    ), expected_refs AS (
      SELECT DISTINCT owner_id,asset_id,kind,resource_id,position_key FROM expected WHERE kind IS NOT NULL
    ), refs AS (
      SELECT r.asset_id,count(*) AS total,count(*) FILTER(WHERE consumer_kind NOT IN (${knownKinds})) AS unknown,
        count(*) FILTER(WHERE e.asset_id IS NULL) AS unverified,
        count(*) FILTER(WHERE r.owner_id<>a.owner_id) AS invalid_owner,
        ${Object.entries(referenceAuditKinds)
          .map(
            ([category, kinds]) =>
              `count(*) FILTER(WHERE consumer_kind IN (${kinds.map((kind) => `'${kind}'`).join(',')})) AS ${category}`,
          )
          .join(',')}
      FROM mio_library_references r JOIN mio_assets a ON a.id=r.asset_id
      LEFT JOIN expected_refs e ON e.owner_id=r.owner_id AND e.asset_id=r.asset_id AND e.kind=r.consumer_kind
        AND e.resource_id=r.resource_id AND e.position_key=r.position_key
      WHERE ($1::uuid[] IS NULL OR r.asset_id=ANY($1::uuid[])) GROUP BY r.asset_id
    ), dependencies AS (
      ${
        available.has('mio_library_media_dependencies')
          ? `SELECT asset_id,count(*) AS n FROM (
        SELECT asset_id FROM mio_library_media_dependencies UNION ALL SELECT source_asset_id FROM mio_library_media_dependencies
      ) edges GROUP BY asset_id`
          : 'SELECT NULL::uuid AS asset_id,0::bigint AS n WHERE false'
      }
    ) SELECT a.id AS "assetId",jsonb_build_object(${columns}) AS holds,
      coalesce(o.sources,'{}'::jsonb) AS sources,coalesce(r.total,0)::text AS "storedReferences",
      coalesce(r.unknown,0)::text AS "unknownReferences",coalesce(d.n,0)::text AS "dependencyEdges",
      coalesce(r.unverified,0)::text AS "unverifiedReferences",
      coalesce(r.invalid_owner,0)::text AS "invalidReferenceOwners",
      coalesce(a.raw_key<>'',false) AS "registeredKeyPresent",false AS "deletionEligible"
      FROM mio_assets a LEFT JOIN positions o ON o.asset_id=a.id LEFT JOIN refs r ON r.asset_id=a.id
      LEFT JOIN dependencies d ON d.asset_id=a.id WHERE a.state='ready' AND ($1::uuid[] IS NULL OR a.id=ANY($1::uuid[])) ORDER BY a.id`;
}

/** Observation only: no eligibility decision, locks, media I/O, migration or reference mutation. */
export async function auditAssetReferences(databaseURL: string, options: Options) {
  if (
    options.assetIds !== undefined &&
    (options.assetIds.length < 1 ||
      options.assetIds.length > 100 ||
      options.assetIds.some((id) => !isUuidV4(id)))
  )
    throw new Error('REFERENCE_AUDIT_INPUT_INVALID');
  const report = {
    type: 'summary' as const,
    mode: 'read-only' as const,
    status: 'failed' as 'complete' | 'failed' | 'interrupted',
    gcEnabled: false as const,
    deletionEligible: false as const,
    snapshotAt: null as string | null,
    assets: 0,
    pages: 0,
    poolClosed: false,
    missingRequestedIds: [] as string[],
    unobservedSources: [] as string[],
    observedSources: [] as string[],
    errorCode: null as string | null,
    sourceIssues: {} as Record<string, string>,
    limits: [
      'External auth/native-conversation source authority is not verified.',
      'Pending task commands and dependency closure need their domain reconciliation; observed zero counts never grant deletion.',
      'Personal recycle roots are observed conservatively; frozen membership and ownership are not verified.',
      'Counts conservatively include stored references and direct positions; overlaps are not unique holder totals.',
    ],
  };
  const url = new URL(databaseURL);
  url.searchParams.set(
    'options',
    `${url.searchParams.get('options') ?? ''} -c default_transaction_read_only=on`,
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
  pool.on('error', failed);
  const check = () => {
    options.signal?.throwIfAborted();
    if (connectionFailed) throw new Error('REFERENCE_AUDIT_DATABASE_FAILED');
  };
  const wanted = options.assetIds === undefined ? null : [...new Set(options.assetIds)];
  const found = new Set<string>();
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
    if (!available.has('mio_assets') || !available.has('mio_library_references'))
      throw new Error('REFERENCE_AUDIT_SCHEMA_REQUIRED');
    report.unobservedSources = [
      ...referenceAuditSources
        .filter((source) => source.tables.some((table) => !available.has(table)))
        .map((source) => source.name),
      'external-auth',
      'external-provider-audio',
      'native-conversation-logs',
      ...(referenceAuditSources.some(
        (source) => source.name === 'drama' && source.tables.every((table) => available.has(table)),
      )
        ? []
        : ['drama-domain']),
      'personal-folder-recycle',
    ];
    report.observedSources = referenceAuditSources
      .filter((source) => source.tables.every((table) => available.has(table)))
      .map((source) => source.name);
    if (!available.has('mio_library_media_dependencies'))
      report.unobservedSources.push('media-dependencies');
    report.snapshotAt = (
      await client.query<{ at: Date }>('SELECT transaction_timestamp() AS at')
    ).rows[0]!.at.toISOString();
    for (const source of referenceAuditSources)
      if (source.tables.every((table) => available.has(table))) {
        check();
        report.sourceIssues[source.name + '-asset-identity'] = (
          await client.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM (${source.sql}) s LEFT JOIN mio_assets a ON a.id=s.asset_id
           WHERE a.id IS NULL OR a.owner_id<>s.owner_id OR a.state<>'ready' OR a.raw_key IS NULL OR a.raw_key=''`,
          )
        ).rows[0]!.n;
      }
    for (const source of referenceAuditChecks)
      if (available.has(source.table)) {
        check();
        report.sourceIssues[source.name] = (
          await client.query<{ n: string }>(source.sql)
        ).rows[0]!.n;
      }
    await client.query('DECLARE mio_reference_audit NO SCROLL CURSOR FOR ' + auditSQL(available), [
      wanted,
    ]);
    for (;;) {
      check();
      const page = await client.query<ReferenceAuditAsset>(
        'FETCH FORWARD 100 FROM mio_reference_audit',
      );
      check();
      if (!page.rows.length) break;
      for (const item of page.rows) if (wanted) found.add(item.assetId);
      await options.onPage({ type: 'assets', snapshotAt: report.snapshotAt, items: page.rows });
      report.assets += page.rows.length;
      report.pages++;
      check();
    }
    await client.query('CLOSE mio_reference_audit');
    await client.query('COMMIT');
    report.missingRequestedIds = wanted?.filter((id) => !found.has(id)) ?? [];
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
