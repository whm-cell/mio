import { Pool } from 'pg';
import type { PoolClient, QueryResult } from 'pg';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { readAssetDatabaseURL } from '../../src/assets/config.ts';
import { checkAssetSchema } from '../../src/assets/schema.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { checkAssetLibrarySchema } from '../../src/asset-library/schema.ts';

type User = { id: string; avatarAssetId: string | null };
type Reference = {
  id: string;
  owner_id: string;
  asset_id: string;
  resource_id: string;
  position_key: string;
};
type Detail = { source: 'user' | 'reference'; id: string; code: string; assetId?: string };
const apply = process.argv.slice(2).includes('--apply');
const report = {
  // Paged auth IDs visited, including disabled/no-avatar users and IDs deleted
  // before an apply's locked reread. Only that reread contributes current/covered.
  scanned: 0,
  // Visited non-null avatar positions, including malformed/unconfirmed originals.
  current: 0,
  // UUID positions with no hold at observation time, even if the original is invalid.
  missing: 0,
  // Previously missing positions whose hold returned a confirmed commit this run.
  // A concurrent identical bind can satisfy this; this is not an INSERT row count.
  bound: 0,
  // Valid originals with an exact existing hold (preview) or successful hold (apply).
  covered: 0,
  // Current positions failing UUID, ownership, ready/raw or image MIME verification.
  invalid: 0,
  // Current positions occupied by another asset, or rejected by the hold as conflicting.
  conflict: 0,
  references_scanned: 0,
  // Malformed held identities are unknown, never counted as coverage or safe to release.
  invalid_reference: 0,
  // Well-formed holds whose source is absent, cleared or now points to another asset.
  // These are deliberately retained; they are not themselves a coverage failure.
  retained_noncurrent: 0,
  details: [] as Detail[],
  omitted_details: 0,
  cleanup_failures: 0,
};
let stopSignal: NodeJS.Signals | null = null;
let poolFailure: unknown;
function interrupt(signal: NodeJS.Signals) {
  stopSignal = signal;
  console.error('AVATAR_REFERENCE_BACKFILL_INTERRUPTING');
}
process.once('SIGINT', () => interrupt('SIGINT'));
process.once('SIGTERM', () => interrupt('SIGTERM'));
function checkStop() {
  if (stopSignal) throw new Error('AVATAR_REFERENCE_BACKFILL_INTERRUPTED');
  if (poolFailure !== undefined) throw poolFailure;
}
function note(detail: Detail) {
  if (report.details.length < 100)
    report.details.push({
      ...detail,
      id: detail.id.slice(0, 128),
      ...(detail.assetId === undefined ? {} : { assetId: detail.assetId.slice(0, 128) }),
    });
  else report.omitted_details++;
}

async function reconcile(row: User, observations: PoolClient, store: AssetStore) {
  const assetId = row.avatarAssetId!;
  if (!isUuidV4(assetId)) {
    report.invalid++;
    note({ source: 'user', id: row.id, code: 'AVATAR_ID_INVALID' });
    return;
  }
  const observed = (
    await observations.query<{
      owner_id: string | null;
      state: string | null;
      has_raw: boolean | null;
      content_type: string | null;
      reference_asset_id: string | null;
    }>(
      `SELECT a.owner_id,a.state,(a.raw_key IS NOT NULL AND a.raw_key<>'') AS has_raw,
              a.content_type,r.asset_id AS reference_asset_id
       FROM (SELECT $1::text::uuid AS id) expected
       LEFT JOIN mio_assets a ON a.id=expected.id
       LEFT JOIN mio_library_references r ON r.owner_id=$2 AND r.consumer_kind='profile-avatar'
         AND r.resource_id=$2 AND r.position_key=$1`,
      [assetId, row.id],
    )
  ).rows[0]!;
  const prior = observed.reference_asset_id;
  if (prior === null) report.missing++;
  const conflict = prior !== null && prior !== assetId;
  if (conflict) {
    report.conflict++;
    note({ source: 'user', id: row.id, assetId, code: 'REFERENCE_CONFLICT' });
  }
  let status =
    observed.owner_id !== row.id
      ? 'not_found'
      : observed.state !== 'ready' || !observed.has_raw
        ? 'not_ready'
        : !['image/jpeg', 'image/png', 'image/webp'].includes(
              observed.content_type?.toLowerCase() ?? '',
            )
          ? 'invalid_type'
          : 'ok';
  checkStop();
  if (apply && !conflict) {
    try {
      // This commits before the caller releases any auth row locks. It deliberately
      // has no compensating release, including on SIGTERM or an uncertain auth commit.
      status = await store.holdAvatarAsset(row.id, assetId);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'LIBRARY_REFERENCE_CONFLICT') throw error;
      report.conflict++;
      note({ source: 'user', id: row.id, assetId, code: 'REFERENCE_CONFLICT' });
      return;
    }
  }
  if (status !== 'ok') {
    report.invalid++;
    note({ source: 'user', id: row.id, assetId, code: 'ASSET_' + status.toUpperCase() });
  } else if (!conflict) {
    if (apply && prior === null) report.bound++;
    if (apply || prior === assetId) report.covered++;
  }
}

async function scanUsers(auth: PoolClient, observations: PoolClient, store: AssetStore) {
  let cursor: string | null = null;
  for (;;) {
    checkStop();
    await auth.query('BEGIN READ ONLY');
    // Use the text primary key, including IDs before the UUID zero sentinel and ''.
    // This bounded page determines traversal only; apply rereads each source below.
    const batch: QueryResult<User> = await auth.query<User>(
      'SELECT id,"avatarAssetId" FROM "user"' +
        (cursor === null ? '' : ' WHERE id>$1::text') +
        ' ORDER BY id LIMIT 100',
      cursor === null ? [] : [cursor],
    );
    await auth.query('COMMIT');
    if (!apply) await observations.query('BEGIN READ ONLY');
    for (const item of batch.rows) {
      checkStop();
      cursor = item.id;
      report.scanned++;
      let row: User | undefined = item;
      if (apply) {
        await auth.query('BEGIN');
        const source: QueryResult<User> = await auth.query<User>(
          'SELECT id,"avatarAssetId" FROM "user" WHERE id=$1::text FOR SHARE',
          [item.id],
        );
        checkStop();
        row = source.rows[0];
        await observations.query('BEGIN READ ONLY');
      }
      if (row && row.avatarAssetId !== null) {
        report.current++;
        await reconcile(row, observations, store);
      }
      if (apply) {
        checkStop();
        await observations.query('COMMIT');
        await auth.query('COMMIT');
      }
    }
    checkStop();
    if (!apply) await observations.query('COMMIT');
    if (batch.rows.length < 100) return;
  }
}

async function scanReferences(auth: PoolClient, observations: PoolClient) {
  let cursor: string | null = null;
  for (;;) {
    checkStop();
    await auth.query('BEGIN READ ONLY');
    await observations.query('BEGIN READ ONLY');
    const batch: QueryResult<Reference> = await observations.query<Reference>(
      "SELECT id,owner_id,asset_id,resource_id,position_key FROM mio_library_references WHERE consumer_kind='profile-avatar'" +
        (cursor === null ? '' : ' AND id>$1::uuid') +
        ' ORDER BY id LIMIT 100',
      cursor === null ? [] : [cursor],
    );
    const users: QueryResult<User> = await auth.query<User>(
      'SELECT id,"avatarAssetId" FROM "user" WHERE id=ANY($1::text[])',
      [batch.rows.map((row) => row.owner_id)],
    );
    const sources = new Map(users.rows.map((row) => [row.id, row.avatarAssetId]));
    for (const row of batch.rows) {
      checkStop();
      cursor = row.id;
      report.references_scanned++;
      if (
        row.resource_id !== row.owner_id ||
        !isUuidV4(row.position_key) ||
        row.position_key !== row.asset_id
      ) {
        report.invalid_reference++;
        note({ source: 'reference', id: row.id, code: 'REFERENCE_IDENTITY_INVALID' });
      } else if (sources.get(row.owner_id) !== row.asset_id) {
        report.retained_noncurrent++;
        note({ source: 'reference', id: row.id, code: 'NONCURRENT_HOLD_RETAINED' });
      }
    }
    await observations.query('COMMIT');
    await auth.query('COMMIT');
    if (batch.rows.length < 100) return;
  }
}

let assets: Pool | undefined;
let authentication: Pool | undefined;
let observations: PoolClient | undefined;
let auth: PoolClient | undefined;
let phase = 'arguments';
let failure: unknown;
try {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== '--apply'))
    throw new Error('AVATAR_REFERENCE_BACKFILL_USAGE');
  phase = 'config';
  const assetURL = readAssetDatabaseURL();
  const authURL = process.env.MIO_AUTH_DATABASE_URL;
  if (!assetURL || !authURL) throw new Error('AVATAR_REFERENCE_BACKFILL_CONFIG');
  if (!['postgres:', 'postgresql:'].includes(new URL(authURL).protocol))
    throw new Error('AVATAR_REFERENCE_BACKFILL_CONFIG');
  const options = {
    max: 2,
    connectionTimeoutMillis: 5000,
    statement_timeout: 15000,
    lock_timeout: 5000,
    query_timeout: 20000,
  };
  assets = new Pool({ ...options, connectionString: assetURL });
  authentication = new Pool({ ...options, max: 1, connectionString: authURL });
  for (const pool of [assets, authentication]) {
    pool.on('error', (error) => (poolFailure = error));
    // Pool error handlers cover idle clients only; holds also borrow a separate client.
    pool.on('connect', (client) => client.on('error', (error) => (poolFailure = error)));
  }
  checkStop();
  phase = 'asset-schema';
  observations = await assets.connect();
  await observations.query('BEGIN READ ONLY');
  await checkAssetSchema(observations);
  await checkAssetLibrarySchema(observations);
  await observations.query('COMMIT');
  checkStop();
  phase = 'auth-schema';
  auth = await authentication.connect();
  await auth.query('BEGIN READ ONLY');
  const schema = await auth.query('SELECT id,"avatarAssetId",disabled FROM "user" LIMIT 0');
  if (schema.fields.some((field, index) => field.dataTypeID !== [25, 25, 16][index]))
    throw new Error('AVATAR_REFERENCE_BACKFILL_AUTH_SCHEMA');
  await auth.query('COMMIT');
  phase = 'users';
  await scanUsers(auth, observations, new AssetStore(assets));
  phase = 'references';
  await scanReferences(auth, observations);
  checkStop();
} catch (error) {
  failure = error;
} finally {
  // Destroying the readers also rolls back any interrupted read/source-lock transaction.
  // Every asset hold owns and closes its own transaction before returning or throwing.
  observations?.release(true);
  auth?.release(true);
  const releases = await Promise.allSettled([assets?.end(), authentication?.end()]);
  const rejected = releases.filter((result) => result.status === 'rejected');
  report.cleanup_failures = rejected.length;
  if (rejected.length && failure === undefined) {
    phase = 'cleanup';
    failure = rejected[0]!.reason;
  }
}
if (failure === undefined && poolFailure !== undefined) failure = poolFailure;
const incomplete =
  failure !== undefined ||
  stopSignal !== null ||
  report.covered < report.current ||
  report.invalid_reference > 0;
const rawCode = (failure as { code?: unknown } | null)?.code;
const errorCode = typeof rawCode === 'string' && /^[0-9A-Z]{5}$/.test(rawCode) ? rawCode : null;
if (incomplete) {
  process.exitCode = 2;
  console.error(
    failure !== undefined || stopSignal
      ? 'AVATAR_REFERENCE_BACKFILL_FAILED'
      : 'AVATAR_REFERENCE_BACKFILL_GAPS',
  );
}
console.log(
  JSON.stringify({
    mode: apply ? 'apply' : 'preview',
    status: incomplete ? 'incomplete' : 'observed',
    phase: incomplete ? phase : 'done',
    errorCode,
    signal: stopSignal,
    ...report,
  }),
);
