import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { sha256Utf8 } from '@mio/foundation/hash';
import { isAudioRawKey, readAudioCloneSample } from './audio-reference-snapshot.ts';
import type { AudioReferenceSnapshot } from './audio-reference-snapshot.ts';

type Source = 'avatar' | 'audio-clone-input' | 'audio-output' | 'voice-preview';
type Kind = 'profile-avatar' | Exclude<Source, 'avatar'>;
type Row = {
  id: string;
  owner_id: string | null;
  asset_id?: string | null;
  request_id?: string;
  digest?: string;
  kind?: string;
  status?: string;
  input?: unknown;
  output_asset_id?: string;
  output_key?: string;
  output_etag?: string | null;
  record_id?: string | null;
  record_owner?: string | null;
  record_asset?: string | null;
};
type Expected = {
  source: Source;
  id: string;
  owner: string;
  asset: string;
  kind: Kind;
  resource: string;
  position: string;
  physical?: AudioReferenceSnapshot;
  optional?: boolean;
  issues: string[];
};
type Reference = {
  id: string;
  owner_id: string;
  asset_id: string;
  consumer_kind: Kind;
  resource_id: string;
  position_key: string;
};
export interface ExternalReferenceObservation {
  source: Source | 'reverse';
  sourceKey: string;
  assetId: string | null;
  issues: string[];
  reserved: boolean;
  retained: true;
  deletionEligible: false;
}
export interface ExternalReferenceAuditPage {
  type: 'external-positions';
  snapshots: Record<string, string>;
  items: ExternalReferenceObservation[];
}
interface Options {
  authDatabaseURL?: string;
  providerDatabaseURL?: string;
  signal?: AbortSignal;
  onPage(page: ExternalReferenceAuditPage): Promise<void>;
}
const jobProjection = `j.id,j.owner_id,j.request_id,j.digest,j.kind,j.status,
  jsonb_build_object('sampleAssetId',j.input->'sampleAssetId','sampleAuthorization',j.input->'sampleAuthorization','sample',j.input->'sample') AS input,
  j.output_asset_id,j.output_key,j.output_etag,r.id AS record_id,r.owner_id AS record_owner,r.asset_id AS record_asset`;
const jobFrom = 'mio_audio_jobs j LEFT JOIN mio_audio_records r ON r.job_id=j.id';
const voiceProjection = 'v.id,c.owner_id,v.preview_asset_id AS asset_id';
const voiceFrom = 'mio_provider_voices v LEFT JOIN mio_provider_configs c ON c.id=v.provider_id';
const referenceKinds: Kind[] = [
  'profile-avatar',
  'audio-clone-input',
  'audio-output',
  'voice-preview',
];

function compile(
  source: 'avatar' | 'job' | 'voice-preview',
  row: Row,
): { expected: Expected[]; invalid: ExternalReferenceObservation[] } {
  const expected: Expected[] = [],
    invalid: ExternalReferenceObservation[] = [];
  const invalidRow = (kind: Source) =>
    invalid.push({
      source: kind,
      sourceKey: sha256Utf8(JSON.stringify([kind, row.id])),
      assetId: null,
      issues: ['SOURCE_IDENTITY_INVALID'],
      reserved: false,
      retained: true,
      deletionEligible: false,
    });
  if (source === 'avatar' || source === 'voice-preview') {
    if (row.asset_id === null || row.asset_id === undefined) return { expected, invalid };
    if (!isUuidV4(row.asset_id) || row.owner_id === null) {
      invalidRow(source);
      return { expected, invalid };
    }
    expected.push({
      source,
      id: row.id,
      owner: row.owner_id,
      asset: row.asset_id,
      kind: source === 'avatar' ? 'profile-avatar' : 'voice-preview',
      resource: row.id,
      position: source === 'avatar' ? row.asset_id : 'preview',
      issues: [],
    });
  } else {
    if (row.kind === 'clone') {
      const sample = readAudioCloneSample(row.input);
      if (
        !sample ||
        !row.request_id ||
        !isUuidV4(row.request_id) ||
        !/^[0-9a-f]{64}$/.test(row.digest ?? '') ||
        row.owner_id === null
      )
        invalidRow('audio-clone-input');
      else
        expected.push({
          source: 'audio-clone-input',
          id: row.id,
          owner: row.owner_id,
          asset: sample.assetId,
          kind: 'audio-clone-input',
          resource: JSON.stringify([row.request_id, row.digest]),
          position: 'sample',
          physical: sample.expected,
          issues: [],
        });
    }
    if (
      !row.output_asset_id ||
      !row.output_key ||
      !isAudioRawKey(row.output_asset_id, row.output_key) ||
      row.owner_id === null
    )
      invalidRow('audio-output');
    else
      expected.push({
        source: 'audio-output',
        id: row.id,
        owner: row.owner_id,
        asset: row.output_asset_id,
        kind: 'audio-output',
        resource: row.id,
        position: 'output',
        physical: { key: row.output_key, etag: row.output_etag ?? null },
        optional: row.status !== 'ready' && !row.record_id,
        issues:
          row.record_id &&
          (row.record_owner !== row.owner_id || row.record_asset !== row.output_asset_id)
            ? ['RECORD_IDENTITY_CONFLICT']
            : [],
      });
  }
  return { expected, invalid };
}

/** Inspect explicitly configured external authorities. Independent snapshots are never a GC grant. */
export async function auditExternalAssetReferences(assetDatabaseURL: string, options: Options) {
  if (!options.authDatabaseURL && !options.providerDatabaseURL)
    throw new Error('REFERENCE_AUDIT_CONFIG_REQUIRED');
  const report = {
    type: 'summary' as const,
    mode: 'read-only' as const,
    scope: 'external' as const,
    status: 'failed' as 'complete' | 'failed' | 'interrupted',
    poolsClosed: false,
    gcEnabled: false as const,
    deletionEligible: false as const,
    crossDatabaseAtomic: false as const,
    snapshots: {} as Record<string, string>,
    positions: 0,
    references: 0,
    issues: 0,
    reservedOutputs: 0,
    unobservedSources: ['native-conversation-logs', 'drama-domain', 'personal-folder-recycle'],
    errorCode: null as string | null,
  };
  const sessions: { name: string; pool: Pool; client?: PoolClient }[] = [];
  let connectionFailed = false;
  const failed = () => {
    connectionFailed = true;
  };
  const check = () => {
    options.signal?.throwIfAborted();
    if (connectionFailed) throw new Error('REFERENCE_AUDIT_DATABASE_FAILED');
  };
  const open = async (name: string, value: string) => {
    const url = new URL(value);
    if (!['postgres:', 'postgresql:'].includes(url.protocol))
      throw new Error('REFERENCE_AUDIT_CONFIG_REQUIRED');
    url.searchParams.set(
      'options',
      (url.searchParams.get('options') ?? '') +
        ' -c default_transaction_read_only=on -c idle_in_transaction_session_timeout=0',
    );
    // pg omits numeric zero; force both startup forms while other snapshots are idle.
    url.searchParams.set('idle_in_transaction_session_timeout', '0');
    const pool = new Pool({
      connectionString: url.href,
      max: 1,
      connectionTimeoutMillis: 5000,
      statement_timeout: 10000,
      query_timeout: 12000,
    });
    const session: { name: string; pool: Pool; client?: PoolClient } = { name, pool };
    sessions.push(session);
    pool.on('error', failed);
    check();
    session.client = await pool.connect();
    session.client.on('error', failed);
    await session.client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    report.snapshots[name] = (
      await session.client.query<{ at: Date }>('SELECT transaction_timestamp() AS at')
    ).rows[0]!.at.toISOString();
    return session.client;
  };
  try {
    const assets = await open('assets', assetDatabaseURL);
    await assets.query(
      'SELECT id,owner_id,raw_key,state,source_etag,size_bytes,content_type,filename FROM mio_assets LIMIT 0',
    );
    await assets.query(
      'SELECT id,owner_id,asset_id,consumer_kind,resource_id,position_key FROM mio_library_references LIMIT 0',
    );
    const auth = options.authDatabaseURL ? await open('auth', options.authDatabaseURL) : undefined;
    const providers = options.providerDatabaseURL
      ? await open('providers', options.providerDatabaseURL)
      : undefined;
    if (auth) await auth.query('SELECT id,"avatarAssetId" FROM "user" LIMIT 0');
    else report.unobservedSources.push('external-auth');
    if (providers) {
      await providers.query(`SELECT ${jobProjection} FROM ${jobFrom} LIMIT 0`);
      await providers.query(`SELECT ${voiceProjection} FROM ${voiceFrom} LIMIT 0`);
    } else report.unobservedSources.push('external-provider-audio');
    const emit = async (items: ExternalReferenceObservation[]) => {
      for (let index = 0; index < items.length; index += 100) {
        check();
        const page = items.slice(index, index + 100);
        await options.onPage({
          type: 'external-positions',
          snapshots: { ...report.snapshots },
          items: page,
        });
        for (const row of page) {
          if (row.source === 'reverse') report.references++;
          else report.positions++;
          report.issues += row.issues.length;
          if (row.reserved) report.reservedOutputs++;
        }
        check();
      }
    };
    const compare = async (expected: Expected[]) => {
      const rows = await assets.query<{
        ordinal: number;
        owner_id: string | null;
        state: string | null;
        raw_key: string | null;
        source_etag: string | null;
        size_bytes: string | null;
        filename: string | null;
        content_type: string | null;
        held: string | null;
      }>(
        `SELECT e.ordinal,a.owner_id,a.state,a.raw_key,a.source_etag,a.size_bytes::text,a.filename,a.content_type,r.asset_id::text AS held
         FROM jsonb_to_recordset($1::jsonb) AS e(ordinal integer,owner text,asset uuid,kind text,resource text,position text)
         LEFT JOIN mio_assets a ON a.id=e.asset LEFT JOIN mio_library_references r ON r.owner_id=e.owner AND r.consumer_kind=e.kind AND r.resource_id=e.resource AND r.position_key=e.position ORDER BY e.ordinal`,
        [
          JSON.stringify(
            expected.map((e, ordinal) => ({
              ordinal,
              owner: e.owner,
              asset: e.asset,
              kind: e.kind,
              resource: e.resource,
              position: e.position,
            })),
          ),
        ],
      );
      return expected.map((entry, index) => {
        const row = rows.rows[index]!,
          physical = entry.physical,
          issues = [...entry.issues];
        const reserved = Boolean(entry.optional && row.owner_id === null);
        if (!reserved) {
          const valid =
            row.owner_id === entry.owner &&
            row.state === 'ready' &&
            Boolean(row.raw_key) &&
            (entry.source !== 'avatar' ||
              ['image/png', 'image/jpeg', 'image/webp'].includes(
                row.content_type?.toLowerCase() ?? '',
              )) &&
            (!physical ||
              (row.raw_key === physical.key &&
                physical.etag !== null &&
                physical.etag.length > 0 &&
                (row.source_etag === physical.etag ||
                  (row.source_etag === null && entry.kind === 'audio-clone-input')) &&
                (physical.sizeBytes === undefined ||
                  Number(row.size_bytes) === physical.sizeBytes) &&
                (physical.filename === undefined || row.filename === physical.filename) &&
                (physical.contentType === undefined ||
                  row.content_type?.toLowerCase() === physical.contentType)));
          if (!valid) issues.push('ASSET_NOT_CONFIRMED');
          if (!row.held) issues.push('REFERENCE_MISSING');
        }
        if (row.held && row.held !== entry.asset) issues.push('REFERENCE_CONFLICT');
        return {
          source: entry.source,
          sourceKey: sha256Utf8(
            JSON.stringify([entry.kind, entry.owner, entry.resource, entry.position]),
          ),
          assetId: entry.asset,
          issues,
          reserved,
          retained: true as const,
          deletionEligible: false as const,
        };
      });
    };
    const scan = async (
      client: PoolClient,
      source: 'avatar' | 'job' | 'voice-preview',
      sql: string,
    ) => {
      await client.query('DECLARE mio_external_audit NO SCROLL CURSOR FOR ' + sql);
      for (;;) {
        check();
        const page = await client.query<Row>('FETCH FORWARD 100 FROM mio_external_audit');
        check();
        if (!page.rows.length) break;
        const compiled = page.rows.map((row) => compile(source, row)),
          expected = compiled.flatMap((row) => row.expected);
        const observed = expected.length ? await compare(expected) : [];
        await emit([...compiled.flatMap((row) => row.invalid), ...observed]);
      }
      await client.query('CLOSE mio_external_audit');
    };
    if (auth)
      await scan(
        auth,
        'avatar',
        'SELECT id,id AS owner_id,"avatarAssetId" AS asset_id FROM "user" WHERE "avatarAssetId" IS NOT NULL ORDER BY id',
      );
    if (providers) {
      await scan(providers, 'job', `SELECT ${jobProjection} FROM ${jobFrom} ORDER BY j.id`);
      await scan(
        providers,
        'voice-preview',
        `SELECT ${voiceProjection} FROM ${voiceFrom} WHERE v.preview_asset_id IS NOT NULL ORDER BY v.id`,
      );
    }
    const kinds = referenceKinds.filter((kind) =>
      kind === 'profile-avatar' ? Boolean(auth) : Boolean(providers),
    );
    await assets.query(
      'DECLARE mio_external_refs NO SCROLL CURSOR FOR SELECT id,owner_id,asset_id,consumer_kind,resource_id,position_key FROM mio_library_references WHERE consumer_kind=ANY($1::text[]) ORDER BY id',
      [kinds],
    );
    for (;;) {
      check();
      const page = await assets.query<Reference>('FETCH FORWARD 100 FROM mio_external_refs');
      check();
      if (!page.rows.length) break;
      // Each position is looked up through its exact authoritative key. No lifetime cache or release.
      const observed: ExternalReferenceObservation[] = [];
      for (const ref of page.rows) {
        check();
        let candidates: Expected[] = [],
          malformed = false;
        if (ref.consumer_kind === 'profile-avatar') {
          malformed =
            ref.resource_id !== ref.owner_id ||
            ref.position_key !== ref.asset_id ||
            !isUuidV4(ref.position_key);
          if (!malformed) {
            const row = (
              await auth!.query<Row>(
                'SELECT id,id AS owner_id,"avatarAssetId" AS asset_id FROM "user" WHERE id=$1',
                [ref.owner_id],
              )
            ).rows[0];
            if (row) candidates = compile('avatar', row).expected;
          }
        } else if (ref.consumer_kind === 'audio-clone-input') {
          let identity: unknown;
          try {
            identity = JSON.parse(ref.resource_id);
          } catch {
            identity = null;
          }
          malformed =
            !Array.isArray(identity) ||
            identity.length !== 2 ||
            typeof identity[0] !== 'string' ||
            !isUuidV4(identity[0]) ||
            typeof identity[1] !== 'string' ||
            !/^[0-9a-f]{64}$/.test(identity[1]) ||
            JSON.stringify(identity) !== ref.resource_id ||
            ref.position_key !== 'sample';
          if (!malformed) {
            const [request, digest] = identity as string[];
            const row = (
              await providers!.query<Row>(
                `SELECT ${jobProjection} FROM ${jobFrom} WHERE j.owner_id=$1 AND j.request_id=$2 AND j.digest=$3 AND j.kind='clone'`,
                [ref.owner_id, request, digest],
              )
            ).rows[0];
            if (row) candidates = compile('job', row).expected;
          }
        } else {
          const output = ref.consumer_kind === 'audio-output';
          malformed =
            !isUuidV4(ref.resource_id) || ref.position_key !== (output ? 'output' : 'preview');
          if (!malformed) {
            const row = (
              await providers!.query<Row>(
                output
                  ? `SELECT ${jobProjection} FROM ${jobFrom} WHERE j.id=$1`
                  : `SELECT ${voiceProjection} FROM ${voiceFrom} WHERE v.id=$1`,
                [ref.resource_id],
              )
            ).rows[0];
            if (row) candidates = compile(output ? 'job' : 'voice-preview', row).expected;
          }
        }
        const matched =
          !malformed &&
          candidates.some(
            (e) =>
              e.owner === ref.owner_id &&
              e.asset === ref.asset_id &&
              e.kind === ref.consumer_kind &&
              e.resource === ref.resource_id &&
              e.position === ref.position_key,
          );
        observed.push({
          source: 'reverse',
          sourceKey: sha256Utf8(JSON.stringify(['reference', ref.id])),
          assetId: ref.asset_id,
          issues: matched
            ? []
            : [
                malformed
                  ? 'REFERENCE_IDENTITY_INVALID'
                  : ref.consumer_kind === 'profile-avatar'
                    ? 'NONCURRENT_REFERENCE'
                    : 'SOURCE_NOT_CONFIRMED',
              ],
          reserved: false,
          retained: true,
          deletionEligible: false,
        });
      }
      await emit(observed);
    }
    await assets.query('CLOSE mio_external_refs');
    check();
    for (const session of sessions) await session.client!.query('COMMIT');
    report.status = 'complete';
  } catch {
    report.status = options.signal?.aborted ? 'interrupted' : 'failed';
    report.errorCode =
      report.status === 'interrupted' ? 'REFERENCE_AUDIT_INTERRUPTED' : 'REFERENCE_AUDIT_FAILED';
    for (const session of sessions) await session.client?.query('ROLLBACK').catch(() => {});
  } finally {
    for (const session of sessions) {
      session.client?.release(connectionFailed);
      session.client?.off('error', failed);
    }
    const closed = await Promise.allSettled(sessions.map((session) => session.pool.end()));
    report.poolsClosed = closed.every((value) => value.status === 'fulfilled');
    if (!report.poolsClosed) {
      report.status = 'failed';
      report.errorCode = 'REFERENCE_AUDIT_CLOSE_FAILED';
    }
  }
  return report;
}
