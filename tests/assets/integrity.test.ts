import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL, checkAssetLibrarySchema } from '../../src/asset-library/schema.ts';
import { recordAssetIntegrities } from '../../src/asset-library/integrity.ts';
import type { AssetIntegrity } from '../../src/asset-library/integrity.ts';
import { authDatabase } from '../support/auth-database.ts';

async function fixture(library = true) {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  onTestFinished(async () => {
    await pool.end();
    await database.close();
  });
  await pool.query(assetSchemaSQL);
  if (library) await pool.query(assetLibrarySchemaSQL);
  const asset = async (ownerId = 'owner') => {
    const assetId = randomUUID();
    const data = Buffer.from('verified bytes ' + assetId);
    const entry: AssetIntegrity = {
      assetId,
      ownerId,
      objectKey: 'mio/raw/' + assetId + '/' + randomUUID(),
      contentType: 'video/mp4',
      sizeBytes: data.length,
      sha256: createHash('sha256').update(data).digest('hex'),
    };
    await pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
       VALUES($1,$2,'original.mp4',$3,$4,$5,$5,'ready',now())`,
      [assetId, ownerId, entry.contentType, entry.sizeBytes, entry.objectKey],
    );
    return entry;
  };
  const record = async (entries: AssetIntegrity[]) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await recordAssetIntegrities(client, entries);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  };
  const rows = async () =>
    (await pool.query('SELECT * FROM mio_library_asset_integrity ORDER BY asset_id')).rows;
  return { database, pool, asset, record, rows };
}

it('adds integrity metadata without changing old assets, inventing hashes or rewriting first verification', async () => {
  const f = await fixture(false);
  const entry = await f.asset();
  const before = (await f.pool.query('SELECT * FROM mio_assets')).rows;
  await f.pool.query(assetLibrarySchemaSQL);
  await f.pool.query(assetLibrarySchemaSQL);
  await checkAssetLibrarySchema(f.pool);
  expect(await f.rows()).toEqual([]);
  expect((await f.pool.query('SELECT * FROM mio_assets')).rows).toEqual(before);
  await f.record([entry]);
  const first = await f.rows();
  expect(first).toEqual([
    {
      asset_id: entry.assetId,
      owner_id: entry.ownerId,
      object_key: entry.objectKey,
      content_type: entry.contentType,
      size_bytes: String(entry.sizeBytes),
      sha256: entry.sha256,
      verified_at: expect.any(Date),
    },
  ]);
  await f.record([entry]);
  expect(await f.rows()).toEqual(first);
  expect((await f.pool.query('SELECT * FROM mio_assets')).rows).toEqual(before);
});

it('records a real batch in three SQL operations instead of one query per file', async () => {
  const f = await fixture();
  const entries: AssetIntegrity[] = [];
  for (let index = 0; index < 128; index++) entries.push(await f.asset());
  const client = await f.pool.connect();
  try {
    await client.query('BEGIN');
    const query = vi.spyOn(client, 'query');
    await recordAssetIntegrities(client, entries);
    expect(query).toHaveBeenCalledTimes(3);
    query.mockRestore();
    await client.query('COMMIT');
  } finally {
    client.release();
  }
  expect(await f.rows()).toHaveLength(128);
});

it.each([
  'digest',
  'zero',
  'fraction',
  'over-limit',
  'duplicate',
  'owner',
  'key',
  'type',
  'size',
  'state',
] as const)(
  'refuses invalid or mismatched verified metadata before registering a batch (%s)',
  async (fault) => {
    const f = await fixture();
    const first = await f.asset(),
      second = await f.asset();
    let entries = [first, { ...second }];
    if (fault === 'digest') entries[1]!.sha256 = 'A'.repeat(64);
    if (fault === 'zero') entries[1]!.sizeBytes = 0;
    if (fault === 'fraction') entries[1]!.sizeBytes = 1.5;
    if (fault === 'over-limit') entries[1]!.sizeBytes = 1073741825;
    if (fault === 'duplicate') entries = [first, first];
    if (fault === 'owner') entries[1]!.ownerId = 'other';
    if (fault === 'key') entries[1]!.objectKey = 'mio/raw/other';
    if (fault === 'type') entries[1]!.contentType = 'audio/mpeg';
    if (fault === 'size') entries[1]!.sizeBytes++;
    if (fault === 'state')
      await f.pool.query("UPDATE mio_assets SET state='pending' WHERE id=$1", [second.assetId]);
    await expect(f.record(entries)).rejects.toThrow(/LIBRARY_(INTEGRITY_INVALID|ASSET_NOT_FOUND)/);
    expect(await f.rows()).toEqual([]);
  },
);

it('rolls back every new batch member on a stored digest conflict without replacing the first row', async () => {
  const f = await fixture();
  const first = await f.asset(),
    second = await f.asset();
  await f.record([first]);
  const before = await f.rows();
  await expect(f.record([second, { ...first, sha256: 'f'.repeat(64) }])).rejects.toThrow(
    'LIBRARY_INTEGRITY_CONFLICT',
  );
  expect(await f.rows()).toEqual(before);
});

it('serializes conflicting first registrations while preserving the winning immutable digest', async () => {
  const f = await fixture();
  const entry = await f.asset();
  const first = await f.pool.connect(),
    second = await f.pool.connect();
  let outcome: Promise<string> | undefined;
  try {
    await first.query('BEGIN');
    await second.query('BEGIN');
    const pid = (await first.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    await recordAssetIntegrities(first, [entry]);
    outcome = recordAssetIntegrities(second, [{ ...entry, sha256: 'e'.repeat(64) }]).then(
      () => 'unexpected-success',
      (error: unknown) => (error instanceof Error ? error.message : 'unexpected-error'),
    );
    await vi.waitFor(
      async () => {
        const blocked = await f.pool.query(
          'SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND application_name=$2',
          [pid, f.database.applicationName],
        );
        expect(blocked.rowCount).toBe(1);
      },
      { timeout: 4000 },
    );
    await first.query('COMMIT');
    expect(await outcome).toBe('LIBRARY_INTEGRITY_CONFLICT');
    await second.query('ROLLBACK');
    expect((await f.rows()).map((row) => row.sha256)).toEqual([entry.sha256]);
  } finally {
    await first.query('ROLLBACK');
    await second.query('ROLLBACK');
    first.release();
    second.release();
    await outcome;
  }
});

it('holds the exact core identity stable until publication commits', async () => {
  const f = await fixture();
  const entry = await f.asset();
  const first = await f.pool.connect();
  let changed: Promise<unknown> | undefined;
  try {
    await first.query('BEGIN');
    const pid = (await first.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    await recordAssetIntegrities(first, [entry]);
    changed = f.pool.query('UPDATE mio_assets SET raw_key=$2 WHERE id=$1', [
      entry.assetId,
      'mio/raw/replaced',
    ]);
    await vi.waitFor(
      async () => {
        expect(
          (
            await f.pool.query(
              'SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND application_name=$2',
              [pid, f.database.applicationName],
            )
          ).rowCount,
        ).toBe(1);
      },
      { timeout: 4000 },
    );
    await first.query('COMMIT');
    await changed;
    expect((await f.rows())[0]).toMatchObject({
      object_key: entry.objectKey,
      sha256: entry.sha256,
    });
  } finally {
    await first.query('ROLLBACK');
    first.release();
    await changed;
  }
});

it('publishes overlapping batches in opposite input order without a metadata insert deadlock', async () => {
  const f = await fixture();
  const entries = [await f.asset(), await f.asset()].sort((a, b) =>
    a.assetId.localeCompare(b.assetId),
  );
  await f.pool
    .query(`CREATE FUNCTION hold_integrity_insert() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN
      IF EXISTS (SELECT 1 FROM mio_library_asset_integrity) THEN
        PERFORM pg_advisory_xact_lock(hashtextextended(current_schema(),4832071));
      END IF;
      RETURN NEW;
    END $body$;
    CREATE TRIGGER pause_integrity_insert BEFORE INSERT ON mio_library_asset_integrity
    FOR EACH ROW EXECUTE FUNCTION hold_integrity_insert()`);
  const first = await f.pool.connect(),
    second = await f.pool.connect(),
    gate = await f.pool.connect();
  const run = async (
    client: typeof first,
    input: AssetIntegrity[],
  ): Promise<{ ok: boolean; code?: string }> => {
    try {
      await client.query('BEGIN');
      await recordAssetIntegrities(client, input);
      await client.query('COMMIT');
      return { ok: true };
    } catch (error) {
      await client.query('ROLLBACK');
      return { ok: false, code: (error as { code?: string }).code ?? 'UNKNOWN' };
    }
  };
  let pendingFirst: ReturnType<typeof run> | undefined;
  let pendingSecond: ReturnType<typeof run> | undefined;
  try {
    const firstPid = (await first.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
      .pid;
    const secondPid = (await second.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
      .rows[0]!.pid;
    const gatePid = (await gate.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
      .pid;
    const blockers = async (pid: number) =>
      (await f.pool.query<{ blockers: number[] }>('SELECT pg_blocking_pids($1) AS blockers', [pid]))
        .rows[0]!.blockers;
    await gate.query('SELECT pg_advisory_lock(hashtextextended(current_schema(),4832071))');
    pendingFirst = run(first, entries);
    await vi.waitFor(async () => expect(await blockers(firstPid)).toContain(gatePid), {
      timeout: 4000,
    });
    pendingSecond = run(second, [...entries].reverse());
    await vi.waitFor(
      async () => {
        expect((await blockers(secondPid)).some((pid) => pid === gatePid || pid === firstPid)).toBe(
          true,
        );
      },
      { timeout: 4000 },
    );
    await gate.query('SELECT pg_advisory_unlock(hashtextextended(current_schema(),4832071))');
    expect(await Promise.all([pendingFirst, pendingSecond])).toEqual([{ ok: true }, { ok: true }]);
    expect((await f.rows()).map((row) => ({ assetId: row.asset_id, sha256: row.sha256 }))).toEqual(
      entries.map((entry) => ({ assetId: entry.assetId, sha256: entry.sha256 })),
    );
  } finally {
    await gate.query('SELECT pg_advisory_unlock_all()');
    await Promise.allSettled([pendingFirst, pendingSecond]);
    await first.query('ROLLBACK');
    await second.query('ROLLBACK');
    first.release();
    second.release();
    gate.release();
  }
}, 15000);
