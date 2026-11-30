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
import type { GcApproval, GcApprovedObject, GcClaim } from '../../src/asset-library/gc-claims.ts';
import { executeGcClaim } from '../../src/asset-library/gc-executor.ts';
import type { VersionedGcStorage } from '../../src/asset-library/gc-executor.ts';
import { authDatabase } from '../support/auth-database.ts';

async function database() {
  const isolated = await authDatabase();
  const pool = new Pool({ connectionString: isolated.observerURL });
  onTestFinished(async () => {
    await pool.end();
    await isolated.close();
  });
  await pool.query(assetSchemaSQL + assetLibrarySchemaSQL + assetGcSchemaSQL);
  await checkAssetGcSchema(pool);
  return pool;
}

function objectFor(overrides: Partial<GcApprovedObject> = {}): GcApprovedObject {
  const assetId = overrides.assetId ?? randomUUID();
  return {
    assetId,
    ownerId: 'owner',
    key: 'mio/raw/' + assetId + '/' + randomUUID(),
    versionId: 'version-1',
    etag: 'etag-1',
    size: 3,
    contentType: 'image/png',
    ...overrides,
  };
}

function approvalFor(object: GcApprovedObject): GcApproval {
  return {
    id: randomUUID(),
    scope: 'disposable-fixture',
    reviewedReportSha256: gcFixtureManifestSha256([object]),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    objects: [object],
  };
}

async function registeredFixture() {
  const pool = await database();
  const object = objectFor();
  const approval = approvalFor(object);
  await registerGcDisposableFixture(pool, object);
  return { pool, object, approval, store: createGcClaimStore(pool) };
}

async function claimCount(pool: Pool) {
  return (await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM mio_library_gc_claims'))
    .rows[0]!.n;
}

it('refuses to relabel any pre-existing ready asset as a disposable fixture', async () => {
  const pool = await database();
  const object = objectFor();
  await pool.query(
    "INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at) VALUES($1,$2,'original.png',$3,$4,$5,$6,'ready',$7,now()+interval '1 day')",
    [
      object.assetId,
      object.ownerId,
      object.contentType,
      object.size,
      'mio/staging/' + object.assetId,
      object.key,
      object.etag,
    ],
  );

  await expect(registerGcDisposableFixture(pool, object)).rejects.toMatchObject({ code: '23505' });
  expect(
    (await pool.query('SELECT state,raw_key FROM mio_assets WHERE id=$1', [object.assetId]))
      .rows[0],
  ).toEqual({ state: 'ready', raw_key: object.key });
  expect(
    (await pool.query('SELECT count(*)::int AS n FROM mio_library_gc_fixture_objects')).rows[0]!.n,
  ).toBe(0);
});

it('rejects tampered manifests, versions, and owners without creating a claim', async () => {
  const { pool, object, approval, store } = await registeredFixture();
  const before = (
    await pool.query('SELECT state,raw_key FROM mio_assets WHERE id=$1', [object.assetId])
  ).rows[0];

  expect(() =>
    store.claim({ ...approval, reviewedReportSha256: 'f'.repeat(64) }, object.assetId),
  ).toThrow('GC_REVIEW_MANIFEST_MISMATCH');

  const alteredVersion = objectFor({ ...object, versionId: 'version-attacker' });
  const versionApproval = approvalFor(alteredVersion);
  await expect(store.claim(versionApproval, object.assetId)).rejects.toThrow(
    'GC_DISPOSABLE_FIXTURE_REQUIRED',
  );

  const alteredOwner = objectFor({ ...object, ownerId: 'other-owner' });
  const ownerApproval = approvalFor(alteredOwner);
  await expect(store.claim(ownerApproval, object.assetId)).rejects.toThrow(
    'GC_OBJECT_IDENTITY_CONFLICT',
  );

  expect(await claimCount(pool)).toBe(0);
  expect(
    (await pool.query('SELECT state,raw_key FROM mio_assets WHERE id=$1', [object.assetId]))
      .rows[0],
  ).toEqual(before);
});

it('rejects a stored marker whose exact version or owner no longer matches', async () => {
  const { pool, object, approval, store } = await registeredFixture();

  await pool.query(
    "UPDATE mio_library_gc_fixture_objects SET object_version='version-replaced' WHERE asset_id=$1",
    [object.assetId],
  );
  await expect(store.claim(approval, object.assetId)).rejects.toThrow(
    'GC_DISPOSABLE_FIXTURE_REQUIRED',
  );

  await pool.query(
    "UPDATE mio_library_gc_fixture_objects SET object_version=$2,owner_id='other-owner' WHERE asset_id=$1",
    [object.assetId, object.versionId],
  );
  await expect(store.claim(approval, object.assetId)).rejects.toThrow(
    'GC_DISPOSABLE_FIXTURE_REQUIRED',
  );

  expect(await claimCount(pool)).toBe(0);
  expect(
    (await pool.query('SELECT state FROM mio_assets WHERE id=$1', [object.assetId])).rows[0].state,
  ).toBe('ready');
});

it('refuses acquire after the disposable marker disappears and keeps the original claim', async () => {
  const { pool, object, approval, store } = await registeredFixture();
  const claim = await store.claim(approval, object.assetId);
  await pool.query('DELETE FROM mio_library_gc_fixture_objects WHERE asset_id=$1', [
    object.assetId,
  ]);

  await expect(store.acquire(claim.id)).rejects.toThrow('GC_DISPOSABLE_FIXTURE_REQUIRED');
  expect(
    (
      await pool.query<GcClaim>(
        'SELECT id,state,lease_id,attempts,completed_at FROM mio_library_gc_claims WHERE id=$1',
        [claim.id],
      )
    ).rows[0],
  ).toEqual({
    id: claim.id,
    state: 'claimed',
    lease_id: claim.lease_id,
    attempts: 0,
    completed_at: null,
  });
  expect(
    (await pool.query('SELECT state FROM mio_assets WHERE id=$1', [object.assetId])).rows[0].state,
  ).toBe('expired');
});

it('keeps repeated claim identity stable and refuses a conflicting approval', async () => {
  const { pool, object, approval, store } = await registeredFixture();
  const first = await store.claim(approval, object.assetId);
  const second = await store.claim(approval, object.assetId);
  expect(second).toEqual(first);

  await expect(store.claim({ ...approval, id: randomUUID() }, object.assetId)).rejects.toThrow(
    'GC_APPROVAL_CONFLICT',
  );
  expect(await claimCount(pool)).toBe(1);
});

it('returns unconfirmed with the claim id when execution loses its lease', async () => {
  const { pool, object, approval, store } = await registeredFixture();
  const claim = await store.claim(approval, object.assetId);
  let exists = true;
  let deletes = 0;
  let replacement: GcClaim | undefined;
  const storage: VersionedGcStorage = {
    async head() {
      if (!replacement) {
        await pool.query(
          "UPDATE mio_library_gc_claims SET lease_until=now()-interval '1 second' WHERE id=$1",
          [claim.id],
        );
        replacement = await store.acquire(claim.id);
      }
      return exists ? { versionId: object.versionId, etag: object.etag, size: object.size } : null;
    },
    async deleteVersion() {
      deletes++;
      exists = false;
    },
  };

  expect(await executeGcClaim(store, storage, claim.id)).toEqual({
    claimId: claim.id,
    status: 'unconfirmed',
  });
  expect(deletes).toBe(1);
  expect(replacement).toBeDefined();
  expect(replacement!.lease_id).not.toBe(claim.lease_id);
  expect(
    (
      await pool.query<GcClaim>(
        'SELECT id,state,lease_id,completed_at FROM mio_library_gc_claims WHERE id=$1',
        [claim.id],
      )
    ).rows[0],
  ).toEqual({
    id: claim.id,
    state: 'deleting',
    lease_id: replacement!.lease_id,
    completed_at: null,
  });
});
