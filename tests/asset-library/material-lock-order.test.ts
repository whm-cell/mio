import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { MaterialAuthStore } from '../../src/materials/auth-store.ts';
import { MaterialStore } from '../../src/materials/store.ts';
import type { MaterialSourceSnapshot } from '../../src/materials/contracts.ts';
import type { AccountCredentialSnapshot } from '../../src/providers/contracts.ts';
import { libraryFixture } from './fixture.ts';

it.each(['history-first', 'registration-first'] as const)(
  'serializes material registration and history recycling at owner accounting (%s)',
  async (order) => {
    const f = await libraryFixture();
    const history = await f.history();
    const groupId = randomUUID(),
      providerId = randomUUID();
    await f.pool.query(
      `INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,
        group_type,name,auth_status,state)
        VALUES($1,$2,'onelink',$3,'aigc','group','not_applicable','ready')`,
      [groupId, f.ownerId, providerId],
    );
    await f.pool.query(
      `INSERT INTO mio_material_group_bindings(id,owner_id,provider_type,group_id,supplier_id,upstream_group_id,state)
       VALUES($1,$2,'onelink',$3,'33','group-fixture','ready')`,
      [randomUUID(), f.ownerId, groupId],
    );
    const registrationName = `${f.database.applicationName}_register`;
    const registrationURL = new URL(f.database.url);
    registrationURL.searchParams.set('application_name', registrationName);
    const registrationPool = new Pool({
      connectionString: registrationURL.toString(),
      max: 1,
      statement_timeout: 5000,
    });
    const materials = new MaterialStore(
      registrationPool,
      new MaterialAuthStore(registrationPool),
      false,
    );
    onTestFinished(() => materials.close());
    const group = await materials.ownedGroup(f.ownerId, groupId);
    const rawKey = (
      await f.pool.query<{ raw_key: string }>('SELECT raw_key FROM mio_assets WHERE id=$1', [
        history.input.assetId,
      ])
    ).rows[0]!.raw_key;
    const source: MaterialSourceSnapshot = {
      version: 1,
      rawKey,
      rawEtag: 'etag',
      size: 42,
      contentType: 'image/png',
      assetType: 'image' as const,
      sha256: 'a'.repeat(64),
      width: 300,
      height: 300,
      pages: 1,
      totalPixels: 90000,
    };
    const credential: AccountCredentialSnapshot = {
      providerConfigId: providerId,
      credentialVersion: 1,
      credential: {
        cipherFormat: 1,
        masterKeyId: 'fixture',
        nonce: 'fixture',
        ciphertext: 'fixture',
        authTag: 'fixture',
      },
    };
    const historyFirst = order === 'history-first';
    await f.pool
      .query(`CREATE FUNCTION pause_first_holder_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(hashtext(current_schema()),17); RETURN NEW; END $$`);
    await f.pool.query(`CREATE TRIGGER pause_first_holder_write BEFORE INSERT ON
      ${historyFirst ? 'mio_recycle_batches' : 'mio_materials'}
      FOR EACH ROW EXECUTE FUNCTION pause_first_holder_write()`);
    const gate = await f.pool.connect();
    const outcomes: Promise<{ ok: true; value: unknown } | { ok: false; error: unknown }>[] = [];
    const observed = (work: Promise<unknown>) =>
      work.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    const register = () =>
      materials.beginRegister(
        f.ownerId,
        randomUUID(),
        'b'.repeat(64),
        group,
        history.input.assetId,
        'source',
        source,
        credential,
        '33',
      );
    const recycle = () =>
      f.service.deleteHistory(f.actor, {
        requestId: randomUUID(),
        historyIds: [history.historyId],
      });
    try {
      const gatePid = (
        await gate.query<{ pid: number }>(
          'SELECT pg_advisory_lock(hashtext(current_schema()),17),pg_backend_pid() AS pid',
        )
      ).rows[0]!.pid;
      outcomes.push(observed(historyFirst ? recycle() : register()));
      let firstPid = 0;
      await vi.waitFor(
        async () => {
          const { rows } = await f.pool.query<{ pid: number }>(
            'SELECT pid FROM pg_stat_activity WHERE application_name=$1 AND $2::int=ANY(pg_blocking_pids(pid))',
            [historyFirst ? f.database.applicationName : registrationName, gatePid],
          );
          expect(rows).toHaveLength(1);
          firstPid = rows[0]!.pid;
        },
        { timeout: 3000, interval: 10 },
      );
      outcomes.push(observed(historyFirst ? register() : recycle()));
      let secondPid = 0;
      await vi.waitFor(
        async () => {
          const { rows } = await f.pool.query<{ pid: number }>(
            'SELECT pid FROM pg_stat_activity WHERE application_name=$1 AND $2::int=ANY(pg_blocking_pids(pid))',
            [historyFirst ? registrationName : f.database.applicationName, firstPid],
          );
          expect(rows).toHaveLength(1);
          secondPid = rows[0]!.pid;
        },
        { timeout: 3000, interval: 10 },
      );
      // The waiting writer must not hold a GC key that the first writer will need next.
      expect(
        (
          await f.pool.query(
            `SELECT 1 FROM pg_locks WHERE pid=$1 AND locktype='advisory'
        AND mode='ExclusiveLock' AND granted`,
            [secondPid],
          )
        ).rows,
      ).toEqual([]);
    } finally {
      await gate.query('SELECT pg_advisory_unlock(hashtext(current_schema()),17)');
      gate.release();
      await Promise.all(outcomes);
    }
    expect(await Promise.all(outcomes)).toEqual([
      { ok: true, value: expect.any(Object) },
      { ok: true, value: expect.any(Object) },
    ]);
    expect(
      (await f.pool.query('SELECT state FROM mio_asset_history WHERE id=$1', [history.historyId]))
        .rows,
    ).toEqual([{ state: 'recycled' }]);
    const holders = (
      await f.pool.query<{ holder_type: string }>(
        'SELECT holder_type FROM mio_asset_holders WHERE owner_id=$1 AND asset_id=$2',
        [f.ownerId, history.input.assetId],
      )
    ).rows.map((row) => row.holder_type);
    expect(holders).toContain('material');
    expect(holders).toContain('recycle_batch');
    expect(holders).not.toContain('history');
    expect(
      (
        await f.pool.query(
          'SELECT used_bytes,object_count FROM mio_storage_usage WHERE owner_id=$1',
          [f.ownerId],
        )
      ).rows,
    ).toEqual([{ used_bytes: '42', object_count: '1' }]);
  },
);
