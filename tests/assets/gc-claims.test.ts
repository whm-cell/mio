import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { assetGcSchemaSQL, checkAssetGcSchema } from '../../src/asset-library/gc-schema.ts';
import {
  createGcClaimStore,
  gcFixtureManifestSha256,
  registerGcDisposableFixture,
} from '../../src/asset-library/gc-claims.ts';
import type { GcApproval } from '../../src/asset-library/gc-claims.ts';
import { executeGcClaim } from '../../src/asset-library/gc-executor.ts';
import type { VersionedGcStorage } from '../../src/asset-library/gc-executor.ts';
import { bindLibraryReference } from '../../src/asset-library/store.ts';
import { authDatabase } from '../support/auth-database.ts';

async function fixture() {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.observerURL });
  onTestFinished(async () => {
    await pool.end();
    await database.close();
  });
  await pool.query(assetSchemaSQL + assetLibrarySchemaSQL + assetGcSchemaSQL);
  await checkAssetGcSchema(pool);
  const assetId = randomUUID();
  const key = 'mio/raw/' + assetId + '/' + randomUUID();
  const approval: GcApproval = {
    id: randomUUID(),
    scope: 'disposable-fixture',
    reviewedReportSha256: '',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    objects: [
      {
        assetId,
        ownerId: 'owner',
        key,
        versionId: 'version-1',
        etag: 'etag',
        size: 3,
        contentType: 'image/png',
      },
    ],
  };
  approval.reviewedReportSha256 = gcFixtureManifestSha256(approval.objects);
  await registerGcDisposableFixture(pool, approval.objects[0]!);
  return { pool, assetId, key, approval, store: createGcClaimStore(pool) };
}

it('requires a bounded disposable approval and rejects existing holds atomically', async () => {
  const { pool, assetId, approval, store } = await fixture();
  expect(() => store.claim({ ...approval, scope: 'production' as never }, assetId)).toThrow(
    'GC_APPROVAL_REQUIRED',
  );
  await pool.query(
    "INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key) VALUES($1,'owner',$2,'unknown-consumer','work','input')",
    [randomUUID(), assetId],
  );
  await expect(store.claim(approval, assetId)).rejects.toThrow('GC_RESOURCE_IN_USE');
  expect(
    (await pool.query('SELECT state FROM mio_assets WHERE id=$1', [assetId])).rows[0].state,
  ).toBe('ready');
  expect(
    (await pool.query('SELECT count(*)::text AS n FROM mio_library_gc_claims')).rows[0].n,
  ).toBe('0');
});

it('cannot relabel an existing asset as disposable or approve an unrelated manifest', async () => {
  const { pool, assetId, approval, store } = await fixture();
  await expect(registerGcDisposableFixture(pool, approval.objects[0]!)).rejects.toThrow();
  expect(() => store.claim({ ...approval, reviewedReportSha256: 'f'.repeat(64) }, assetId)).toThrow(
    'GC_REVIEW_MANIFEST_MISMATCH',
  );
  await pool.query('DELETE FROM mio_library_gc_fixture_objects WHERE asset_id=$1', [assetId]);
  await expect(store.claim(approval, assetId)).rejects.toThrow('GC_DISPOSABLE_FIXTURE_REQUIRED');
  expect(
    (await pool.query('SELECT state FROM mio_assets WHERE id=$1', [assetId])).rows[0].state,
  ).toBe('ready');
});

it('claim and reference acquisition serialize and cannot both succeed', async () => {
  const { pool, assetId, approval, store } = await fixture();
  const bind = async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await bindLibraryReference(client, {
        ownerId: 'owner',
        assetId,
        consumerKind: 'canvas-result',
        resourceId: 'canvas',
        positionKey: 'result',
      });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  };
  const results = await Promise.allSettled([store.claim(approval, assetId), bind()]);
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  const counts = (
    await pool.query(
      'SELECT (SELECT count(*) FROM mio_library_gc_claims)::int AS claims,(SELECT count(*) FROM mio_library_references)::int AS refs',
    )
  ).rows[0];
  expect(counts.claims + counts.refs).toBe(1);
});

it('persistent claims block raw SQL binding as well as the normal helper', async () => {
  const { pool, assetId, approval, store } = await fixture();
  const claim = await store.claim(approval, assetId);
  expect((await store.claim(approval, assetId)).id).toBe(claim.id);
  await expect(
    pool.query(
      "INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key) VALUES($1,'owner',$2,'canvas-result','canvas','result')",
      [randomUUID(), assetId],
    ),
  ).rejects.toThrow('GC_ASSET_BUSY');
  expect(
    (await pool.query('SELECT state FROM mio_assets WHERE id=$1', [assetId])).rows[0].state,
  ).toBe('expired');
});

it('lost deletion receipts recover the original version without a second DELETE', async () => {
  const { pool, assetId, approval, store } = await fixture();
  const claim = await store.claim(approval, assetId);
  let exists = true,
    deletes = 0;
  const storage: VersionedGcStorage = {
    async head() {
      return exists ? { versionId: 'version-1', etag: 'etag', size: 3 } : null;
    },
    async deleteVersion(key, version) {
      expect(key).toBe(approval.objects[0]!.key);
      expect(version).toBe('version-1');
      deletes++;
      exists = false;
      throw new Error('response lost after server deletion');
    },
  };
  expect((await executeGcClaim(store, storage, claim.id)).status).toBe('unconfirmed');
  expect((await executeGcClaim(store, storage, claim.id)).status).toBe('completed');
  expect(deletes).toBe(1);
  expect(
    (await pool.query('SELECT state,error_code FROM mio_library_gc_claims WHERE id=$1', [claim.id]))
      .rows[0],
  ).toEqual({ state: 'completed', error_code: null });
});

it('changed object versions and permission failures never delete or mark completion', async () => {
  const { pool, assetId, approval, store } = await fixture();
  const claim = await store.claim(approval, assetId);
  let deletes = 0;
  const storage: VersionedGcStorage = {
    async head() {
      return { versionId: 'replacement', etag: 'new', size: 3 };
    },
    async deleteVersion() {
      deletes++;
    },
  };
  expect((await executeGcClaim(store, storage, claim.id)).status).toBe('unconfirmed');
  storage.head = async () => {
    throw new Error('403');
  };
  expect((await executeGcClaim(store, storage, claim.id)).status).toBe('unconfirmed');
  expect(deletes).toBe(0);
  expect(
    (await pool.query('SELECT completed_at FROM mio_library_gc_claims WHERE id=$1', [claim.id]))
      .rows[0].completed_at,
  ).toBeNull();
});

it('active leases exclude a second executor and stale owners cannot settle a replacement lease', async () => {
  const { pool, assetId, approval, store } = await fixture();
  const claim = await store.claim(approval, assetId);
  const leased = (await store.acquire(claim.id))!;
  expect(await store.acquire(claim.id)).toBeUndefined();
  await pool.query(
    "UPDATE mio_library_gc_claims SET lease_until=now()-interval '1 second' WHERE id=$1",
    [claim.id],
  );
  const recovered = (await store.acquire(claim.id))!;
  expect(recovered.lease_id).not.toBe(leased.lease_id);
  await expect(store.settle(leased, true)).rejects.toThrow('GC_LEASE_LOST');
  await store.settle(recovered, false);
});
