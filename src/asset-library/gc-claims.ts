import { epochMs } from '@mio/foundation/time';
import { sha256Utf8 } from '@mio/foundation/hash';
import type { Pool, PoolClient } from 'pg';
import { createId, isUuidV4 } from '@mio/foundation/identifiers';
import { referenceAuditSources } from './reference-audit-sources.ts';

export interface GcApprovedObject {
  assetId: string;
  ownerId: string;
  key: string;
  versionId: string;
  etag: string;
  size: number;
  contentType: string;
}
export interface GcApproval {
  id: string;
  scope: 'disposable-fixture';
  reviewedReportSha256: string;
  expiresAt: string;
  objects: readonly GcApprovedObject[];
}
export interface GcClaim {
  id: string;
  asset_id: string;
  owner_id: string;
  approval_id: string;
  object_key: string;
  object_version: string;
  etag: string;
  size_bytes: string;
  content_type: string;
  state: 'claimed' | 'deleting' | 'completed';
  lease_id: string;
  lease_until: Date;
}

/** Canonical fixture inventory binds review to newly registered experiment objects. */
export function gcFixtureManifestSha256(objects: readonly GcApprovedObject[]) {
  return sha256Utf8(
    JSON.stringify({
      scope: 'disposable-fixture',
      objects: [...objects]
        .sort((a, b) => a.assetId.localeCompare(b.assetId))
        .map((object) => [
          object.assetId,
          object.ownerId,
          object.key,
          object.versionId,
          object.etag,
          object.size,
          object.contentType,
        ]),
    }),
  );
}

/** Historical/production execution awaits complete accepted consumer coverage. */
export function validateGcApproval(approval: GcApproval): void {
  const deadline = Date.parse(approval.expiresAt);
  if (
    approval.scope !== 'disposable-fixture' ||
    !isUuidV4(approval.id) ||
    !/^[0-9a-f]{64}$/.test(approval.reviewedReportSha256) ||
    !Number.isFinite(deadline) ||
    deadline <= epochMs() ||
    deadline > epochMs() + 24 * 60 * 60 * 1000 ||
    approval.objects.length < 1 ||
    approval.objects.length > 100 ||
    new Set(approval.objects.map((item) => item.assetId)).size !== approval.objects.length ||
    approval.objects.some((item) => {
      const segments = item.key.split('/');
      return (
        !isUuidV4(item.assetId) ||
        !item.ownerId ||
        segments.length !== 4 ||
        segments[0] !== 'mio' ||
        segments[1] !== 'raw' ||
        segments[2] !== item.assetId ||
        !isUuidV4(segments[3] ?? '') ||
        !item.versionId ||
        item.versionId === 'null' ||
        !item.etag ||
        !Number.isSafeInteger(item.size) ||
        item.size < 1 ||
        !item.contentType
      );
    })
  )
    throw new Error('GC_APPROVAL_REQUIRED');
  if (gcFixtureManifestSha256(approval.objects) !== approval.reviewedReportSha256)
    throw new Error('GC_REVIEW_MANIFEST_MISMATCH');
}

async function transaction<T>(pool: Pool, action: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='10s'");
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Stored references, including unknown kinds, always retain the object. */
async function assertUnheld(client: PoolClient, assetId: string) {
  const references = await client.query(
    'SELECT 1 FROM mio_library_references WHERE asset_id=$1 LIMIT 1',
    [assetId],
  );
  if (references.rowCount) throw new Error('GC_RESOURCE_IN_USE');
  for (const source of referenceAuditSources) {
    const tables = await client.query<{ present: boolean }>(
      'SELECT bool_and(to_regclass(name) IS NOT NULL) AS present FROM unnest($1::text[]) name',
      [[...source.tables]],
    );
    if (!tables.rows[0]?.present) continue;
    const positions = await client.query(
      'SELECT 1 FROM (' + source.sql + ') observed WHERE asset_id=$1 LIMIT 1',
      [assetId],
    );
    if (positions.rowCount) throw new Error('GC_RESOURCE_IN_USE');
  }
  // Packages require a complete frozen inventory; never infer a cascade from provenance.
  const dependencies = await client.query(
    'SELECT 1 FROM mio_library_media_dependencies WHERE source_asset_id=$1 OR asset_id=$1 LIMIT 1',
    [assetId],
  );
  if (dependencies.rowCount) throw new Error('GC_DEPENDENCY_REVIEW_REQUIRED');
}

/** Creates a new experiment asset and marker atomically; existing originals cannot be relabelled. */
export async function registerGcDisposableFixture(pool: Pool, input: GcApprovedObject) {
  const approval: GcApproval = {
    id: createId(),
    scope: 'disposable-fixture',
    reviewedReportSha256: gcFixtureManifestSha256([input]),
    expiresAt: new Date(epochMs() + 60_000).toISOString(),
    objects: [input],
  };
  validateGcApproval(approval);
  await transaction(pool, async (client) => {
    await client.query(
      "INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at) VALUES($1,$2,'gc-disposable-fixture',$3,$4,$5,$6,'ready',$7,clock_timestamp())",
      [
        input.assetId,
        input.ownerId,
        input.contentType,
        input.size,
        'mio/staging/' + input.assetId,
        input.key,
        input.etag,
      ],
    );
    await client.query(
      'INSERT INTO mio_library_gc_fixture_objects(asset_id,owner_id,object_key,object_version,etag,size_bytes,content_type,manifest_sha256) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [
        input.assetId,
        input.ownerId,
        input.key,
        input.versionId,
        input.etag,
        input.size,
        input.contentType,
        approval.reviewedReportSha256,
      ],
    );
  });
  return { object: input, manifestSha256: approval.reviewedReportSha256 };
}

/** An approved claim closes ready-state admission before any object-store I/O. */
export function createGcClaimStore(pool: Pool) {
  return {
    claim(approval: GcApproval, assetId: string): Promise<GcClaim> {
      validateGcApproval(approval);
      const approved = approval.objects.find((item) => item.assetId === assetId);
      if (!approved) throw new Error('GC_APPROVAL_REQUIRED');
      return transaction(pool, async (client) => {
        const assets = await client.query<{
          owner_id: string;
          raw_key: string | null;
          size_bytes: string;
          content_type: string;
          state: string;
        }>(
          'SELECT owner_id,raw_key,size_bytes,content_type,state FROM mio_assets WHERE id=$1 FOR UPDATE',
          [assetId],
        );
        const asset = assets.rows[0];
        if (
          !asset ||
          asset.owner_id !== approved.ownerId ||
          asset.raw_key !== approved.key ||
          Number(asset.size_bytes) !== approved.size ||
          asset.content_type !== approved.contentType
        )
          throw new Error('GC_OBJECT_IDENTITY_CONFLICT');
        const fixture = await client.query(
          'SELECT 1 FROM mio_library_gc_fixture_objects WHERE asset_id=$1 AND owner_id=$2 AND object_key=$3 AND object_version=$4 AND etag=$5 AND size_bytes=$6 AND content_type=$7 AND manifest_sha256=$8 FOR SHARE',
          [
            assetId,
            approved.ownerId,
            approved.key,
            approved.versionId,
            approved.etag,
            approved.size,
            approved.contentType,
            gcFixtureManifestSha256([approved]),
          ],
        );
        if (!fixture.rowCount) throw new Error('GC_DISPOSABLE_FIXTURE_REQUIRED');
        const previous = (
          await client.query<GcClaim>(
            'SELECT * FROM mio_library_gc_claims WHERE asset_id=$1 FOR UPDATE',
            [assetId],
          )
        ).rows[0];
        if (previous) {
          if (
            previous.approval_id !== approval.id ||
            previous.object_version !== approved.versionId ||
            previous.etag !== approved.etag
          )
            throw new Error('GC_APPROVAL_CONFLICT');
          return previous;
        }
        if (asset.state !== 'ready') throw new Error('GC_OBJECT_IDENTITY_CONFLICT');
        await assertUnheld(client, assetId);
        const claim = (
          await client.query<GcClaim>(
            "INSERT INTO mio_library_gc_claims(id,asset_id,owner_id,approval_id,object_key,object_version,etag,size_bytes,content_type,state,lease_id,lease_until) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'claimed',$10,clock_timestamp()) RETURNING *",
            [
              createId(),
              assetId,
              approved.ownerId,
              approval.id,
              approved.key,
              approved.versionId,
              approved.etag,
              approved.size,
              approved.contentType,
              createId(),
            ],
          )
        ).rows[0]!;
        await client.query("UPDATE mio_assets SET state='expired' WHERE id=$1", [assetId]);
        return claim;
      });
    },
    acquire(id: string): Promise<GcClaim | undefined> {
      return transaction(pool, async (client) => {
        const initial = (
          await client.query<GcClaim>('SELECT * FROM mio_library_gc_claims WHERE id=$1', [id])
        ).rows[0];
        if (!initial) throw new Error('GC_CLAIM_NOT_FOUND');
        await client.query('SELECT id FROM mio_assets WHERE id=$1 FOR UPDATE', [initial.asset_id]);
        const claim = (
          await client.query<GcClaim>(
            "UPDATE mio_library_gc_claims SET lease_id=$2,lease_until=clock_timestamp()+interval '5 minutes',state='deleting',attempts=attempts+1,error_code=NULL,updated_at=clock_timestamp() WHERE id=$1 AND state<>'completed' AND lease_until<=clock_timestamp() RETURNING *",
            [id, createId()],
          )
        ).rows[0];
        if (claim) {
          const fixture = await client.query(
            'SELECT 1 FROM mio_library_gc_fixture_objects WHERE asset_id=$1 AND owner_id=$2 AND object_key=$3 AND object_version=$4 AND etag=$5 AND size_bytes=$6 AND content_type=$7 FOR SHARE',
            [
              claim.asset_id,
              claim.owner_id,
              claim.object_key,
              claim.object_version,
              claim.etag,
              claim.size_bytes,
              claim.content_type,
            ],
          );
          if (!fixture.rowCount) throw new Error('GC_DISPOSABLE_FIXTURE_REQUIRED');
          const asset = (
            await client.query<{
              owner_id: string;
              raw_key: string | null;
              size_bytes: string;
              content_type: string;
              state: string;
            }>(
              'SELECT owner_id,raw_key,size_bytes,content_type,state FROM mio_assets WHERE id=$1',
              [claim.asset_id],
            )
          ).rows[0];
          if (
            !asset ||
            asset.owner_id !== claim.owner_id ||
            asset.raw_key !== claim.object_key ||
            asset.size_bytes !== claim.size_bytes ||
            asset.content_type !== claim.content_type ||
            asset.state !== 'expired'
          )
            throw new Error('GC_OBJECT_IDENTITY_CONFLICT');
          await assertUnheld(client, claim.asset_id);
        }
        return claim;
      });
    },
    settle(claim: GcClaim, completed: boolean) {
      return pool
        .query(
          "UPDATE mio_library_gc_claims SET state=CASE WHEN $3 THEN 'completed' ELSE state END,completed_at=CASE WHEN $3 THEN clock_timestamp() ELSE NULL END,error_code=CASE WHEN $3 THEN NULL ELSE 'GC_OBJECT_UNCONFIRMED' END,lease_until=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1 AND lease_id=$2 AND state='deleting' AND lease_until>clock_timestamp() RETURNING id",
          [claim.id, claim.lease_id, completed],
        )
        .then((result) => {
          if (!result.rowCount) throw new Error('GC_LEASE_LOST');
        });
    },
  };
}
