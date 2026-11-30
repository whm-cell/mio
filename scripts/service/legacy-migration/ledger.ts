import type { Pool, PoolClient } from 'pg';
import type { MigrationIdentity, SourceIdentity } from './load-model.ts';

export class MigrationError extends Error {
  readonly code: string;
  readonly kind: string | undefined;
  readonly sourceId: string | undefined;

  constructor(code: string, kind?: string, sourceId?: string) {
    super(code);
    this.code = code;
    this.kind = kind;
    this.sourceId = sourceId;
  }
}

export function conflict(kind: string, source: SourceIdentity): never {
  throw new MigrationError('MIGRATION_INPUT_CONFLICT', kind, source.sourceId);
}

interface Mapping {
  readonly target_id: string;
  readonly source_digest: string;
}
type SourceFact = SourceIdentity & { readonly kind: string };
type MappingTable = 'mio_legacy_migration_map' | 'mio_legacy_migration_receipts';

const mediaTables = `
CREATE TABLE IF NOT EXISTS mio_legacy_migration_source_facts (
  kind text NOT NULL, source_id text NOT NULL, source_digest text NOT NULL
    CHECK (source_digest ~ '^[0-9a-f]{64}$'), PRIMARY KEY(kind,source_id)
);
CREATE TABLE IF NOT EXISTS mio_legacy_migration_map (
  kind text NOT NULL, source_id text NOT NULL, source_digest text NOT NULL
    CHECK (source_digest ~ '^[0-9a-f]{64}$'), target_id text NOT NULL,
  PRIMARY KEY(kind,source_id)
);
CREATE TABLE IF NOT EXISTS mio_legacy_migration_uploads (
  source_id text PRIMARY KEY, source_digest text NOT NULL, asset_id uuid NOT NULL UNIQUE,
  object_key text NOT NULL UNIQUE, size_bytes bigint NOT NULL, content_type text NOT NULL,
  sha256 text NOT NULL, md5 text NOT NULL, put_etag text, verified_etag text
);
CREATE TABLE IF NOT EXISTS mio_legacy_migration_archive (
  kind text NOT NULL, source_id text NOT NULL, owner_id text, payload jsonb NOT NULL,
  PRIMARY KEY(kind,source_id)
);
CREATE TABLE IF NOT EXISTS mio_legacy_migration_discovery (
  provider_id uuid PRIMARY KEY, refresh_seq integer NOT NULL,
  state text NOT NULL CHECK (state IN ('dispatching','connected','rejected','uncertain')),
  error_code text
);
`;

// The local receipt shares the domain transaction and bridges a lost commit acknowledgement.
export const migrationReceiptSQL = `
CREATE TABLE IF NOT EXISTS mio_legacy_migration_receipts (
  kind text NOT NULL, source_id text NOT NULL, source_digest text NOT NULL
    CHECK (source_digest ~ '^[0-9a-f]{64}$'), target_id text NOT NULL,
  PRIMARY KEY(kind,source_id)
);
`;

const sourceRows = `jsonb_to_recordset($1::jsonb)
  AS s(kind text,"sourceId" text,"sourceDigest" text)`;

export async function checkSourceFacts(client: PoolClient, facts: readonly SourceFact[]) {
  const { rows } = await client.query<SourceFact>(
    `SELECT s.kind,s."sourceId",s."sourceDigest" FROM ${sourceRows}
      JOIN mio_legacy_migration_source_facts f ON f.kind=s.kind AND f.source_id=s."sourceId"
      WHERE f.source_digest<>s."sourceDigest" LIMIT 1`,
    [JSON.stringify(facts)],
  );
  const changed = rows[0];
  if (changed) conflict(changed.kind, changed);
}

export function recordSourceFacts(client: PoolClient, facts: readonly SourceFact[]) {
  return client.query(
    `INSERT INTO mio_legacy_migration_source_facts(kind,source_id,source_digest)
      SELECT kind,"sourceId","sourceDigest" FROM ${sourceRows} ON CONFLICT DO NOTHING`,
    [JSON.stringify(facts)],
  );
}

export async function priorMapping(
  client: PoolClient,
  kind: string,
  source: SourceIdentity,
  table: MappingTable = 'mio_legacy_migration_map',
): Promise<string | undefined> {
  const {
    rows: [row],
  } = await client.query<Mapping>(
    `SELECT target_id,source_digest FROM ${table} WHERE kind=$1 AND source_id=$2`,
    [kind, source.sourceId],
  );
  if (row && row.source_digest !== source.sourceDigest) conflict(kind, source);
  return row?.target_id;
}

export function writeMapping(
  client: PoolClient,
  kind: string,
  source: SourceIdentity,
  targetId: string,
  table: MappingTable = 'mio_legacy_migration_map',
) {
  return client.query(
    `INSERT INTO ${table}(kind,source_id,source_digest,target_id) VALUES($1,$2,$3,$4)`,
    [kind, source.sourceId, source.sourceDigest, targetId],
  );
}

export async function writeDomainRow(
  client: PoolClient,
  kind: string,
  source: MigrationIdentity,
  write: () => Promise<unknown>,
): Promise<boolean> {
  const prior = await priorMapping(client, kind, source);
  if (prior !== undefined) {
    if (prior !== source.id) conflict(kind, source);
    return false;
  }
  await write();
  await writeMapping(client, kind, source, source.id);
  return true;
}

// The same client owns the session lock and all media writes, including after network I/O.
export async function withMigrationJournal<T>(
  pool: Pool,
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  let locked = false;
  const disconnected = () => {
    discard = true;
  };
  client.on('error', disconnected);
  try {
    locked = (
      await client.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended('mio:legacy-migration:'||current_schema(),0)) AS acquired",
      )
    ).rows[0]!.acquired;
    if (!locked) throw new MigrationError('MIGRATION_BUSY');
    await inMediaTransaction(client, () => client.query(mediaTables));
    return await run(client);
  } finally {
    if (locked && !discard) {
      try {
        await client.query(
          "SELECT pg_advisory_unlock(hashtextextended('mio:legacy-migration:'||current_schema(),0))",
        );
      } catch {
        discard = true;
      }
    }
    client.removeListener('error', disconnected);
    client.release(discard);
  }
}

export async function inMediaTransaction<T>(
  client: PoolClient,
  write: () => Promise<T>,
): Promise<T> {
  await client.query('BEGIN');
  try {
    const value = await write();
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}
