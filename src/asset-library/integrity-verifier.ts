import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import type { Duplex } from 'node:stream';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { createLogger } from '@mio/foundation/logging';
import { MAX_ASSET_BYTES } from '../assets/contracts.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { recordAssetIntegrities } from './integrity.ts';

type Phase =
  | 'database-read'
  | 'head-before'
  | 'stream'
  | 'head-after'
  | 'database-recheck'
  | 'commit'
  | 'cleanup'
  | 'complete';
type FailureCode =
  | 'ASSET_UNAVAILABLE'
  | 'ASSET_CHANGED'
  | 'INTEGRITY_CONFLICT'
  | 'OBJECT_CHANGED'
  | 'OBJECT_UNAVAILABLE'
  | 'STORAGE_UNAVAILABLE'
  | 'DATABASE_UNAVAILABLE'
  | 'DATABASE_CLEANUP_FAILED'
  | 'ABORTED'
  | 'TIMEOUT';
export interface IntegrityVerificationReport {
  assetId: string;
  mode: 'preview' | 'apply';
  status: 'verified' | 'failed';
  write: 'not-applied' | 'applied' | 'unknown';
  phase: Phase;
  databaseClosed: boolean;
  pendingObjectCalls: number;
  sizeBytes?: number;
  sha256?: string;
  errorCode?: FailureCode;
}
type Registered = {
  id: string;
  owner_id: string;
  raw_key: string | null;
  content_type: string;
  size_bytes: string;
  state: string;
  source_etag: string | null;
  sha256: string | null;
  integrity_owner_id: string | null;
  integrity_key: string | null;
  integrity_type: string | null;
  integrity_size: string | null;
};
class VerificationFailure extends Error {
  readonly code: FailureCode;
  constructor(code: FailureCode) {
    super(code);
    this.code = code;
  }
}
const log = createLogger('app', 'asset-integrity-verifier');

function controlledKey(assetId: string, key: string | null) {
  if (
    !key ||
    key.length > 512 ||
    !/^mio\/(raw|derived|media|audio)\/[a-zA-Z0-9/_\-.]+$/.test(key) ||
    key.split('/').some((part) => !part || part === '.' || part === '..')
  )
    return false;
  const prefix = `mio/raw/${assetId}/`;
  return (
    !key.startsWith('mio/raw/') || (key.startsWith(prefix) && isUuidV4(key.slice(prefix.length)))
  );
}
function registered(row: Registered | undefined): asserts row is Registered & { raw_key: string } {
  if (
    !row ||
    row.state !== 'ready' ||
    !controlledKey(row.id, row.raw_key) ||
    !row.owner_id ||
    !row.content_type ||
    !Number.isSafeInteger(Number(row.size_bytes)) ||
    Number(row.size_bytes) < 1 ||
    Number(row.size_bytes) > MAX_ASSET_BYTES
  )
    throw new VerificationFailure('ASSET_UNAVAILABLE');
  if (
    row.sha256 !== null &&
    (!/^[a-f0-9]{64}$/.test(row.sha256) ||
      row.integrity_owner_id !== row.owner_id ||
      row.integrity_key !== row.raw_key ||
      row.integrity_type !== row.content_type ||
      row.integrity_size !== row.size_bytes)
  )
    throw new VerificationFailure('INTEGRITY_CONFLICT');
}
async function readRegistered(client: PoolClient, id: string, lock = false) {
  const result = await client.query<Registered>(
    `SELECT a.id,a.owner_id,a.raw_key,a.content_type,a.size_bytes,a.state,a.source_etag,
       d.sha256,d.owner_id AS integrity_owner_id,d.object_key AS integrity_key,
       d.content_type AS integrity_type,d.size_bytes AS integrity_size
     FROM mio_assets a LEFT JOIN mio_library_asset_integrity d ON d.asset_id=a.id
     WHERE a.id=$1 ${lock ? 'FOR SHARE OF a' : ''}`,
    [id],
  );
  const row = result.rows[0];
  registered(row);
  return row;
}
function checkHead(head: { size: number; etag: string }, size: number, etag?: string) {
  if (
    head.size !== size ||
    typeof head.etag !== 'string' ||
    !head.etag ||
    head.etag.length > 256 ||
    /[\u0000-\u001f\u007f]/.test(head.etag) ||
    (etag !== undefined && head.etag !== etag)
  )
    throw new VerificationFailure('OBJECT_CHANGED');
}
function failureCode(error: unknown, signal: AbortSignal, phase: Phase): FailureCode {
  if (error instanceof VerificationFailure) return error.code;
  if (signal.aborted) return signal.reason?.name === 'TimeoutError' ? 'TIMEOUT' : 'ABORTED';
  const message = error instanceof Error ? error.message : '';
  if (message === 'LIBRARY_INTEGRITY_CONFLICT') return 'INTEGRITY_CONFLICT';
  if (message === 'LIBRARY_ASSET_NOT_FOUND') return 'ASSET_CHANGED';
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  if (status === 412) return 'OBJECT_CHANGED';
  if (status === 404) return 'OBJECT_UNAVAILABLE';
  return phase === 'head-before' || phase === 'head-after' || phase === 'stream'
    ? 'STORAGE_UNAVAILABLE'
    : 'DATABASE_UNAVAILABLE';
}

/** One explicit registered asset; media reads never hold a database transaction open. */
export async function verifyAssetIntegrity(
  databaseURL: string,
  objects: Pick<AssetObjectStore, 'head' | 'readSha256'>,
  request: { assetId: string; apply?: boolean; signal: AbortSignal },
): Promise<IntegrityVerificationReport> {
  if (!isUuidV4(request.assetId.toLowerCase())) throw new Error('ASSET_INTEGRITY_INPUT_INVALID');
  const report: IntegrityVerificationReport = {
    assetId: request.assetId.toLowerCase(),
    mode: request.apply ? 'apply' : 'preview',
    status: 'failed',
    write: 'not-applied',
    phase: 'database-read',
    databaseClosed: false,
    pendingObjectCalls: 0,
  };
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(180_000)]);
  const configured = new URL(databaseURL);
  if (!request.apply)
    configured.searchParams.set(
      'options',
      (configured.searchParams.get('options') ?? '') + ' -c default_transaction_read_only=on',
    );
  const pool = new Pool({
    connectionString: configured.href,
    max: 1,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
    lock_timeout: 3000,
    idle_in_transaction_session_timeout: 10000,
    query_timeout: 15000,
  });
  pool.on('error', () => log.error('INTEGRITY_DATABASE_CONNECTION_ERROR'));
  const connections = new Map<Duplex, Promise<void>>();
  pool.on('connect', (client) => {
    client.on('error', () => log.error('INTEGRITY_DATABASE_CONNECTION_ERROR'));
    // pg-pool removes idle clients before their socket teardown completes. Observe
    // actual local socket closure, including clients discarded after a query failure.
    const stream = (client as unknown as { connection: { stream: Duplex } }).connection.stream;
    connections.set(
      stream,
      new Promise<void>((resolve) =>
        stream.once('close', () => {
          connections.delete(stream);
          resolve();
        }),
      ),
    );
  });
  let pendingObjects = 0;
  // HEAD has no SDK abort API. Stop waiting locally; its bounded SDK request may still finish later.
  async function object<T>(start: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    return new Promise<T>((resolve, reject) => {
      const abort = () => {
        signal.removeEventListener('abort', abort);
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      Promise.resolve()
        .then(async () => {
          signal.throwIfAborted();
          pendingObjects++;
          try {
            return await start();
          } finally {
            pendingObjects--;
          }
        })
        .then(
          (value) => {
            signal.removeEventListener('abort', abort);
            resolve(value);
          },
          (error: unknown) => {
            signal.removeEventListener('abort', abort);
            reject(error);
          },
        );
    });
  }
  async function transaction<T>(write: boolean, action: (client: PoolClient) => Promise<T>) {
    signal.throwIfAborted();
    const client = await pool.connect();
    let discard = false;
    try {
      signal.throwIfAborted();
      await client.query(write ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      signal.throwIfAborted();
      const value = await action(client);
      signal.throwIfAborted();
      if (write) {
        report.phase = 'commit';
        report.write = 'unknown';
      }
      await client.query('COMMIT');
      if (write) report.write = 'applied';
      signal.throwIfAborted();
      return value;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discard = true;
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }
  try {
    if (!objects.readSha256) throw new VerificationFailure('STORAGE_UNAVAILABLE');
    const before = await transaction(false, (client) => readRegistered(client, report.assetId));
    const size = Number(before.size_bytes);
    report.sizeBytes = size;
    report.phase = 'head-before';
    const first = await object(() => objects.head(before.raw_key));
    checkHead(
      first,
      size,
      !before.raw_key.startsWith('mio/raw/') && before.source_etag ? before.source_etag : undefined,
    );
    report.phase = 'stream';
    const digest = await object(() =>
      objects.readSha256!(before.raw_key, first.etag, size, signal),
    );
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new VerificationFailure('STORAGE_UNAVAILABLE');
    report.phase = 'head-after';
    checkHead(await object(() => objects.head(before.raw_key)), size, first.etag);
    if (before.sha256 !== null && before.sha256 !== digest)
      throw new VerificationFailure('INTEGRITY_CONFLICT');
    report.sha256 = digest;
    report.phase = 'database-recheck';
    await transaction(Boolean(request.apply), async (client) => {
      const current = await readRegistered(client, report.assetId, Boolean(request.apply));
      if (
        current.owner_id !== before.owner_id ||
        current.raw_key !== before.raw_key ||
        current.content_type !== before.content_type ||
        current.size_bytes !== before.size_bytes ||
        current.source_etag !== before.source_etag
      )
        throw new VerificationFailure('ASSET_CHANGED');
      if (current.sha256 !== null && current.sha256 !== digest)
        throw new VerificationFailure('INTEGRITY_CONFLICT');
      if (request.apply)
        await recordAssetIntegrities(client, [
          {
            assetId: current.id,
            ownerId: current.owner_id,
            objectKey: current.raw_key,
            contentType: current.content_type,
            sizeBytes: size,
            sha256: digest,
          },
        ]);
    });
    report.status = 'verified';
    report.phase = 'complete';
  } catch (error) {
    report.errorCode = failureCode(error, signal, report.phase);
  } finally {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all([pool.end(), Promise.all([...connections.values()])]),
        new Promise<never>((_resolve, reject) => {
          deadline = setTimeout(() => reject(new Error('DATABASE_CLOSE_TIMEOUT')), 5000);
        }),
      ]);
    } catch {
      if (deadline) clearTimeout(deadline);
      // The one-shot verifier owns these sockets. A stalled graceful shutdown must
      // not retain the CLI past its deadline or imply the confirmed write was lost.
      for (const stream of connections.keys()) stream.destroy();
      await Promise.race([
        Promise.all([...connections.values()]),
        new Promise<void>((resolve) => {
          deadline = setTimeout(resolve, 1000);
        }),
      ]);
      if (report.status === 'verified') {
        report.status = 'failed';
        report.phase = 'cleanup';
        report.errorCode = 'DATABASE_CLEANUP_FAILED';
      }
    } finally {
      if (deadline) clearTimeout(deadline);
      report.databaseClosed = connections.size === 0;
    }
    report.pendingObjectCalls = pendingObjects;
  }
  return report;
}
