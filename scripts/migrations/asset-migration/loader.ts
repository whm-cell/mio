import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { bindLibraryReference, registerLibraryOutput } from '../../../src/asset-library/store.ts';
import type { InventoryObject, InventoryPlan } from './inventory.ts';
import { inputHash } from './format.ts';
import type { DeferredRecord, MigrationMediaType } from './format.ts';
import { MigrationConflictError, prepareTarget } from './database.ts';
import type { MigrationObjectTransport } from './transport.ts';

interface ObjectMapping {
  source_object_id: string;
  owner_id: string;
  source_sha256: string;
  size_bytes: string;
  filename: string;
  content_type: string;
  target_asset_id: string;
  raw_key: string;
  attempt_id: string;
  object_etag: string | null;
  state: 'reserved' | 'uploaded' | 'registered';
}

export interface ApplyResult {
  report: MigrationReport;
  writes: {
    uploadedObjects: number;
    registeredObjects: number;
    references: number;
    generatedOutputs: number;
    tombstones: number;
    missing: number;
    deferred: number;
  };
}

export interface MigrationReport {
  formatVersion: 1;
  mode: 'dry-run' | 'apply';
  snapshotFingerprint: string;
  classificationFingerprint: string;
  records: InventoryPlan['counts']['records'];
  references: InventoryPlan['counts']['references'];
  physicalObjects: InventoryPlan['counts']['objects'];
  reconciliation: {
    referencesClosed: true;
    physicalObjectsClosed: true;
    immediateUploads: number;
  };
  unreferenced: Array<{ path: string; sizeBytes: number }>;
  missing: Array<{ sourceId: string; objectId: string; path: string; ownerId: string }>;
  suppressed: Array<{ objectId: string; path: string; ownerId: string; referenceCount: number }>;
  deferred: Array<{ sourceId: string; domain: string; reason: string }>;
  target: null | {
    registeredObjects: number;
    loadedRecords: number;
    tombstoneRows: number;
    missingReferenceRows: number;
    deferredRows: number;
    generatedHistories: number;
  };
}

function isNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  return statusCode === 404 || statusCode === '404';
}

function conflictFrom(error: unknown): never {
  if (error instanceof MigrationConflictError) throw error;
  const message = error instanceof Error ? error.message : String(error);
  if (/CONFLICT|ASSET_NOT_FOUND|changed|mismatch/i.test(message))
    throw new MigrationConflictError(message);
  throw error;
}

async function withTransaction<T>(
  pool: Pool,
  operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function reserveObject(pool: Pool, object: InventoryObject): Promise<ObjectMapping> {
  const targetAssetId = randomUUID();
  const attemptId = randomUUID();
  return withTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO mio_migration_object_mappings
       (source_object_id,owner_id,source_sha256,size_bytes,filename,content_type,target_asset_id,raw_key,attempt_id,state)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'reserved')
       ON CONFLICT(source_object_id) DO NOTHING`,
      [
        object.objectId,
        object.ownerId,
        object.sha256,
        object.sizeBytes,
        object.filename,
        object.contentType,
        targetAssetId,
        `mio/raw/${targetAssetId}/${attemptId}`,
        attemptId,
      ],
    );
    const row = (
      await client.query<ObjectMapping>(
        `SELECT source_object_id,owner_id,source_sha256,size_bytes,filename,content_type,
          target_asset_id,raw_key,attempt_id,object_etag,state
         FROM mio_migration_object_mappings WHERE source_object_id=$1 FOR UPDATE`,
        [object.objectId],
      )
    ).rows[0];
    if (!row) throw new Error('MIGRATION_OBJECT_RESERVATION_MISSING');
    if (
      row.owner_id !== object.ownerId ||
      row.source_sha256 !== object.sha256 ||
      row.size_bytes !== String(object.sizeBytes) ||
      row.filename !== object.filename ||
      row.content_type !== object.contentType
    )
      throw new MigrationConflictError(`source object changed: ${object.objectId}`);
    return row;
  });
}

async function verifyRegisteredAsset(pool: Pool, mapping: ObjectMapping): Promise<boolean> {
  const row = (
    await pool.query<{
      owner_id: string | null;
      raw_key: string | null;
      state: string | null;
      size_bytes: string | null;
      integrity_owner_id: string | null;
      integrity_object_key: string | null;
      integrity_size_bytes: string | null;
      integrity_sha256: string | null;
    }>(
      `SELECT a.owner_id,a.raw_key,a.state,a.size_bytes::text AS size_bytes,
        i.owner_id AS integrity_owner_id,i.object_key AS integrity_object_key,
        i.size_bytes::text AS integrity_size_bytes,i.sha256 AS integrity_sha256
       FROM mio_assets a
       LEFT JOIN mio_library_asset_integrity i ON i.asset_id=a.id
       WHERE a.id=$1`,
      [mapping.target_asset_id],
    )
  ).rows[0];
  return Boolean(
    row &&
    row.owner_id === mapping.owner_id &&
    row.raw_key === mapping.raw_key &&
    row.state === 'ready' &&
    row.size_bytes === mapping.size_bytes &&
    row.integrity_owner_id === mapping.owner_id &&
    row.integrity_object_key === mapping.raw_key &&
    row.integrity_size_bytes === mapping.size_bytes &&
    row.integrity_sha256 === mapping.source_sha256,
  );
}

async function registerAsset(
  pool: Pool,
  object: InventoryObject,
  mapping: ObjectMapping,
  etag: string,
): Promise<void> {
  await withTransaction(pool, async (client) => {
    const current = (
      await client.query<ObjectMapping>(
        `SELECT source_object_id,owner_id,source_sha256,size_bytes,filename,content_type,
          target_asset_id,raw_key,attempt_id,object_etag,state
         FROM mio_migration_object_mappings WHERE source_object_id=$1 FOR UPDATE`,
        [object.objectId],
      )
    ).rows[0];
    if (!current)
      throw new MigrationConflictError(`object mapping disappeared: ${object.objectId}`);
    if (current.state === 'registered') return;
    if (current.source_sha256 !== object.sha256 || current.size_bytes !== String(object.sizeBytes))
      throw new MigrationConflictError(
        `source object changed before registration: ${object.objectId}`,
      );
    const inserted = await client.query(
      `INSERT INTO mio_assets
       (id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,created_at,expires_at,staging_deleted_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,'ready',$8,clock_timestamp(),clock_timestamp()+interval '100 years',clock_timestamp())
       ON CONFLICT(id) DO NOTHING`,
      [
        mapping.target_asset_id,
        object.ownerId,
        object.filename,
        object.contentType,
        object.sizeBytes,
        `migration/${mapping.target_asset_id}`,
        mapping.raw_key,
        etag,
      ],
    );
    if (!inserted.rowCount) {
      const existing = (
        await client.query<{
          owner_id: string;
          raw_key: string;
          state: string;
          size_bytes: string;
        }>('SELECT owner_id,raw_key,state,size_bytes FROM mio_assets WHERE id=$1 FOR UPDATE', [
          mapping.target_asset_id,
        ])
      ).rows[0];
      if (
        !existing ||
        existing.owner_id !== object.ownerId ||
        existing.raw_key !== mapping.raw_key ||
        existing.state !== 'ready' ||
        existing.size_bytes !== String(object.sizeBytes)
      )
        throw new MigrationConflictError(`asset identity conflict: ${mapping.target_asset_id}`);
    }
    const integrity = await client.query(
      `INSERT INTO mio_library_asset_integrity(asset_id,owner_id,object_key,content_type,size_bytes,sha256)
       VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(asset_id) DO NOTHING`,
      [
        mapping.target_asset_id,
        object.ownerId,
        mapping.raw_key,
        object.contentType,
        object.sizeBytes,
        object.sha256,
      ],
    );
    if (!integrity.rowCount) {
      const existing = (
        await client.query<{
          owner_id: string;
          object_key: string;
          sha256: string;
          size_bytes: string;
        }>(
          'SELECT owner_id,object_key,sha256,size_bytes FROM mio_library_asset_integrity WHERE asset_id=$1 FOR UPDATE',
          [mapping.target_asset_id],
        )
      ).rows[0];
      if (
        !existing ||
        existing.owner_id !== object.ownerId ||
        existing.object_key !== mapping.raw_key ||
        existing.sha256 !== object.sha256 ||
        existing.size_bytes !== String(object.sizeBytes)
      )
        throw new MigrationConflictError(`asset integrity conflict: ${mapping.target_asset_id}`);
    }
    await client.query(
      `UPDATE mio_migration_object_mappings
       SET state='registered',object_etag=$2,updated_at=clock_timestamp()
       WHERE source_object_id=$1`,
      [object.objectId, etag],
    );
  });
}

async function loadObject(
  pool: Pool,
  transport: MigrationObjectTransport,
  uploadsDirectory: string,
  object: InventoryObject,
  writes: ApplyResult['writes'],
): Promise<void> {
  const mapping = await reserveObject(pool, object);
  if (mapping.state === 'registered') {
    if (!(await verifyRegisteredAsset(pool, mapping)))
      throw new MigrationConflictError(`registered asset is missing: ${mapping.target_asset_id}`);
    return;
  }
  let etag = mapping.object_etag;
  let found: { size: number; etag: string; sha256?: string } | undefined;
  try {
    found = await transport.head(mapping.raw_key);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  if (found) {
    if (found.size !== object.sizeBytes)
      throw new MigrationConflictError(`COS size changed: ${object.objectId}`);
    if (found.sha256 !== undefined && found.sha256 !== object.sha256)
      throw new MigrationConflictError(`COS SHA-256 changed: ${object.objectId}`);
    if (found.sha256 === undefined && (!etag || found.etag !== etag))
      throw new MigrationConflictError(
        `COS object cannot be identified safely: ${object.objectId}`,
      );
    etag = found.etag;
  } else {
    const path = join(uploadsDirectory, ...object.path.split('/'));
    const uploaded = await transport.upload(
      mapping.raw_key,
      uploadsDirectory,
      path,
      object.sizeBytes,
      object.contentType,
      object.sha256,
    );
    etag = uploaded.etag;
    writes.uploadedObjects++;
  }
  if (!etag) throw new MigrationConflictError(`COS ETag missing: ${object.objectId}`);
  await withTransaction(pool, (client) =>
    client.query(
      `UPDATE mio_migration_object_mappings SET state='uploaded',object_etag=$2,updated_at=clock_timestamp()
       WHERE source_object_id=$1 AND state IN ('reserved','uploaded')`,
      [object.objectId, etag],
    ),
  );
  await registerAsset(pool, object, mapping, etag);
  writes.registeredObjects++;
}

interface MappingRow {
  input_sha256: string;
  target_id: string | null;
  target_output_id: string | null;
  target_history_id: string | null;
}

async function beginRecord(
  client: PoolClient,
  kind: string,
  sourceId: string,
  ownerId: string,
  hash: string,
): Promise<MappingRow | null> {
  const inserted = await client.query<MappingRow>(
    `INSERT INTO mio_migration_record_mappings(kind,source_id,owner_id,input_sha256)
     VALUES($1,$2,$3,$4) ON CONFLICT(kind,source_id) DO NOTHING
     RETURNING input_sha256,target_id,target_output_id,target_history_id`,
    [kind, sourceId, ownerId, hash],
  );
  if (inserted.rowCount) return null;
  const existing = (
    await client.query<MappingRow>(
      `SELECT input_sha256,target_id,target_output_id,target_history_id
       FROM mio_migration_record_mappings WHERE kind=$1 AND source_id=$2 FOR UPDATE`,
      [kind, sourceId],
    )
  ).rows[0];
  if (!existing) throw new MigrationConflictError(`record mapping missing: ${kind}:${sourceId}`);
  if (existing.input_sha256 !== hash)
    throw new MigrationConflictError(`source record changed: ${kind}:${sourceId}`);
  return existing;
}

async function finishRecord(
  client: PoolClient,
  kind: string,
  sourceId: string,
  targetId: string | null,
  outputId: string | null,
  historyId: string | null,
): Promise<void> {
  await client.query(
    `UPDATE mio_migration_record_mappings
     SET target_id=$3,target_output_id=$4,target_history_id=$5,loaded_at=clock_timestamp()
     WHERE kind=$1 AND source_id=$2`,
    [kind, sourceId, targetId, outputId, historyId],
  );
}

async function recordMissing(
  client: PoolClient,
  planRecord: {
    sourceId: string;
    objectId: string;
    ownerId: string;
    path: string;
    inputSha256: string;
  },
) {
  const hash = planRecord.inputSha256;
  const inserted = await client.query(
    `INSERT INTO mio_migration_missing_references(source_id,object_id,owner_id,path,input_sha256)
     VALUES($1,$2,$3,$4,$5) ON CONFLICT(source_id) DO NOTHING`,
    [planRecord.sourceId, planRecord.objectId, planRecord.ownerId, planRecord.path, hash],
  );
  if (!inserted.rowCount) {
    const existing = (
      await client.query<{ input_sha256: string }>(
        'SELECT input_sha256 FROM mio_migration_missing_references WHERE source_id=$1 FOR UPDATE',
        [planRecord.sourceId],
      )
    ).rows[0];
    if (!existing || existing.input_sha256 !== hash)
      throw new MigrationConflictError(`missing reference changed: ${planRecord.sourceId}`);
  }
}

async function loadTarget(
  pool: Pool,
  transport: MigrationObjectTransport,
  plan: InventoryPlan,
  uploadsDirectory: string,
  priorDeferred: readonly DeferredRecord[] = [],
): Promise<ApplyResult['writes']> {
  await prepareTarget(pool);
  const prior = new Map(priorDeferred.map((record) => [record.sourceId, record]));
  if (prior.size !== priorDeferred.length)
    throw new MigrationConflictError('duplicate prior deferred');
  const records = [...plan.tombstones, ...plan.mediaReferences, ...plan.generatedOutputs];
  const expected = new Map(
    records.map((record) => [JSON.stringify([record.kind, record.sourceId]), inputHash(record)]),
  );
  const existing = await pool.query<{ kind: string; source_id: string; input_sha256: string }>(
    `SELECT kind,source_id,input_sha256 FROM mio_migration_record_mappings
     WHERE (kind,source_id) IN (SELECT * FROM unnest($1::text[],$2::text[]))`,
    [records.map((record) => record.kind), records.map((record) => record.sourceId)],
  );
  for (const row of existing.rows)
    if (expected.get(JSON.stringify([row.kind, row.source_id])) !== row.input_sha256)
      throw new MigrationConflictError(`source record changed: ${row.kind}:${row.source_id}`);
  const deferred = await pool.query<{ source_id: string; input_sha256: string }>(
    'SELECT source_id,input_sha256 FROM mio_migration_deferred_records WHERE source_id=ANY($1::text[])',
    [plan.deferred.map((record) => record.sourceId)],
  );
  const deferredHashes = new Map(
    plan.deferred.map((record) => [record.sourceId, inputHash(record)]),
  );
  const resolved = await pool.query<{ source_id: string }>(
    'SELECT source_id FROM mio_migration_deferred_resolutions WHERE source_id=ANY($1::text[])',
    [plan.deferred.map((record) => record.sourceId)],
  );
  if (resolved.rows.length)
    throw new MigrationConflictError(`deferred already resolved: ${resolved.rows[0]!.source_id}`);
  for (const output of plan.generatedOutputs)
    if (deferredHashes.has(output.sourceId))
      throw new MigrationConflictError(
        `deferred output requires reconciliation: ${output.sourceId}`,
      );
  for (const row of deferred.rows)
    if (deferredHashes.get(row.source_id) !== row.input_sha256)
      throw new MigrationConflictError(`deferred record changed: ${row.source_id}`);
  const previouslyDeferred = await pool.query<{
    source_id: string;
    input_sha256: string;
    domain: string;
  }>(
    'SELECT source_id,input_sha256,domain FROM mio_migration_deferred_records WHERE source_id=ANY($1::text[])',
    [plan.generatedOutputs.map((record) => record.sourceId)],
  );
  for (const row of previouslyDeferred.rows) {
    const original = prior.get(row.source_id);
    if (
      !original ||
      original.domain !== 'legacy-generated-assets' ||
      row.domain !== original.domain ||
      inputHash(original) !== row.input_sha256
    )
      throw new MigrationConflictError(`deferred output requires reconciliation: ${row.source_id}`);
  }
  const missing = await pool.query<{ source_id: string; input_sha256: string }>(
    'SELECT source_id,input_sha256 FROM mio_migration_missing_references WHERE source_id=ANY($1::text[])',
    [plan.missing.map((record) => record.sourceId)],
  );
  const missingHashes = new Map(
    plan.missing.map((record) => [record.sourceId, record.inputSha256]),
  );
  for (const row of missing.rows)
    if (missingHashes.get(row.source_id) !== row.input_sha256)
      throw new MigrationConflictError(`missing reference changed: ${row.source_id}`);
  const writes: ApplyResult['writes'] = {
    uploadedObjects: 0,
    registeredObjects: 0,
    references: 0,
    generatedOutputs: 0,
    tombstones: 0,
    missing: 0,
    deferred: 0,
  };
  for (const object of plan.objects)
    await loadObject(pool, transport, uploadsDirectory, object, writes);

  const assets = new Map(
    (
      await pool.query<{ source_object_id: string; target_asset_id: string }>(
        `SELECT source_object_id,target_asset_id FROM mio_migration_object_mappings
         WHERE state='registered' AND source_object_id=ANY($1::text[])`,
        [plan.objects.map((object) => object.objectId)],
      )
    ).rows.map((row) => [row.source_object_id, row.target_asset_id]),
  );

  await withTransaction(pool, async (client) => {
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':asset-migration-records',0))",
    );
    for (const tombstone of plan.tombstones) {
      const hash = inputHash(tombstone);
      const existing = await beginRecord(
        client,
        'generated-tombstone',
        tombstone.sourceId,
        tombstone.ownerId,
        hash,
      );
      if (existing) {
        const row = (
          await client.query<{ input_sha256: string }>(
            'SELECT input_sha256 FROM mio_migration_generated_tombstones WHERE owner_id=$1 AND dedupe_key=$2 FOR UPDATE',
            [tombstone.ownerId, tombstone.dedupeKey],
          )
        ).rows[0];
        if (!row || row.input_sha256 !== hash)
          throw new MigrationConflictError(`tombstone changed: ${tombstone.dedupeKey}`);
        continue;
      }
      await client.query(
        `INSERT INTO mio_migration_generated_tombstones(dedupe_key,source_id,owner_id,deleted_at,input_sha256)
         VALUES($1,$2,$3,$4,$5)`,
        [tombstone.dedupeKey, tombstone.sourceId, tombstone.ownerId, tombstone.deletedAt, hash],
      );
      await finishRecord(
        client,
        'generated-tombstone',
        tombstone.sourceId,
        tombstone.dedupeKey,
        null,
        null,
      );
      writes.tombstones++;
    }

    for (const deferred of plan.deferred) {
      const resolved = await client.query(
        'SELECT 1 FROM mio_migration_deferred_resolutions WHERE source_id=$1',
        [deferred.sourceId],
      );
      if (resolved.rowCount)
        throw new MigrationConflictError(`deferred already resolved: ${deferred.sourceId}`);
      const hash = inputHash(deferred);
      const inserted = await client.query(
        `INSERT INTO mio_migration_deferred_records(source_id,domain,reason,input_sha256)
         VALUES($1,$2,$3,$4) ON CONFLICT(source_id) DO NOTHING`,
        [deferred.sourceId, deferred.domain, deferred.reason, hash],
      );
      if (!inserted.rowCount) {
        const row = (
          await client.query<{ input_sha256: string }>(
            'SELECT input_sha256 FROM mio_migration_deferred_records WHERE source_id=$1 FOR UPDATE',
            [deferred.sourceId],
          )
        ).rows[0];
        if (!row || row.input_sha256 !== hash)
          throw new MigrationConflictError(`deferred record changed: ${deferred.sourceId}`);
      } else writes.deferred++;
    }

    for (const missing of plan.missing) {
      await recordMissing(client, missing);
      writes.missing++;
    }

    for (const record of plan.mediaReferences) {
      if (record.sourceState !== 'active') continue;
      const assetId = assets.get(record.objectId);
      if (!assetId) continue;
      const hash = inputHash(record);
      const existing = await beginRecord(
        client,
        record.kind,
        record.sourceId,
        record.ownerId,
        hash,
      );
      if (existing) continue;
      try {
        const referenceId = await bindLibraryReference(client, {
          ownerId: record.ownerId,
          assetId,
          consumerKind: record.consumerKind,
          resourceId: record.resourceId,
          positionKey: record.positionKey,
        });
        await finishRecord(client, record.kind, record.sourceId, referenceId, null, null);
        writes.references++;
      } catch (error) {
        conflictFrom(error);
      }
    }

    for (const output of plan.generatedOutputs) {
      const pending = await client.query<{ domain: string; reason: string; input_sha256: string }>(
        'SELECT domain,reason,input_sha256 FROM mio_migration_deferred_records WHERE source_id=$1 FOR UPDATE',
        [output.sourceId],
      );
      const original = prior.get(output.sourceId);
      if (
        pending.rowCount &&
        (!original ||
          original.domain !== 'legacy-generated-assets' ||
          pending.rows[0]!.domain !== original.domain ||
          pending.rows[0]!.input_sha256 !== inputHash(original))
      )
        throw new MigrationConflictError(
          `deferred output requires reconciliation: ${output.sourceId}`,
        );
      const assetId = assets.get(output.objectId);
      if (!assetId) continue;
      const hash = inputHash(output);
      const existing = await beginRecord(
        client,
        output.kind,
        output.sourceId,
        output.ownerId,
        hash,
      );
      if (existing) {
        const resolution = await client.query<{
          old_input_sha256: string;
          new_input_sha256: string;
          target_output_id: string;
        }>(
          'SELECT old_input_sha256,new_input_sha256,target_output_id FROM mio_migration_deferred_resolutions WHERE source_id=$1',
          [output.sourceId],
        );
        const audit = resolution.rows[0];
        if (
          (audit &&
            (audit.new_input_sha256 !== hash ||
              audit.target_output_id !== existing.target_output_id ||
              (original && audit.old_input_sha256 !== inputHash(original)))) ||
          (original && !audit)
        )
          throw new MigrationConflictError(`deferred resolution changed: ${output.sourceId}`);
        continue;
      }
      const tombstone = await client.query(
        'SELECT 1 FROM mio_migration_generated_tombstones WHERE dedupe_key=$1 AND owner_id=$2',
        [output.dedupeKey, output.ownerId],
      );
      if (tombstone.rowCount) {
        if (pending.rowCount)
          throw new MigrationConflictError(
            `deferred output suppressed by tombstone: ${output.sourceId}`,
          );
        await finishRecord(client, output.kind, output.sourceId, null, null, null);
        continue;
      }
      try {
        const claimed = await client.query(
          `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id,completed_at)
           VALUES($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT(source_kind,business_task_id,output_index) DO NOTHING RETURNING id`,
          [
            randomUUID(),
            output.ownerId,
            `legacy:${output.sourceDomain}`,
            output.businessTaskId,
            output.outputIndex,
            assetId,
            output.completedAt === null ? null : new Date(output.completedAt),
          ],
        );
        if (!claimed.rowCount)
          throw new MigrationConflictError(`output position already claimed: ${output.sourceId}`);
        const registered = await registerLibraryOutput(client, {
          ownerId: output.ownerId,
          sourceKind: `legacy:${output.sourceDomain}`,
          businessTaskId: output.businessTaskId,
          outputIndex: output.outputIndex,
          assetId,
          completedAt: output.completedAt === null ? null : new Date(output.completedAt),
          displayName: output.displayName,
          mediaType: output.mediaType as MigrationMediaType,
          sourceSnapshot: {
            ...output.sourceSnapshot,
            legacyMigration: {
              sourceId: output.sourceId,
              objectId: output.objectId,
              dedupeKey: output.dedupeKey,
            },
          },
        });
        if (pending.rowCount) {
          const previous = pending.rows[0]!;
          await client.query(
            `INSERT INTO mio_migration_deferred_resolutions(source_id,old_domain,old_reason,old_input_sha256,new_input_sha256,target_output_id)
             VALUES($1,$2,$3,$4,$5,$6)`,
            [
              output.sourceId,
              previous.domain,
              previous.reason,
              previous.input_sha256,
              hash,
              registered.outputId,
            ],
          );
          await client.query('DELETE FROM mio_migration_deferred_records WHERE source_id=$1', [
            output.sourceId,
          ]);
        }
        await finishRecord(
          client,
          output.kind,
          output.sourceId,
          registered.outputId,
          registered.outputId,
          registered.historyId,
        );
        writes.generatedOutputs++;
      } catch (error) {
        conflictFrom(error);
      }
    }
  });
  return writes;
}

async function targetState(
  pool: Pool,
  plan: InventoryPlan,
): Promise<NonNullable<MigrationReport['target']>> {
  const recordPairs = [
    ...plan.mediaReferences.map((record) => ({ kind: record.kind, sourceId: record.sourceId })),
    ...plan.generatedOutputs.map((record) => ({ kind: record.kind, sourceId: record.sourceId })),
    ...plan.tombstones.map((record) => ({ kind: record.kind, sourceId: record.sourceId })),
  ];
  const row = (
    await pool.query<{
      registered_objects: string;
      loaded_records: string;
      tombstone_rows: string;
      missing_reference_rows: string;
      deferred_rows: string;
      generated_histories: string;
    }>(
      `SELECT
        (SELECT count(*) FROM mio_migration_object_mappings WHERE state='registered' AND source_object_id=ANY($1::text[]))::text AS registered_objects,
        (SELECT count(*) FROM mio_migration_record_mappings
          WHERE (kind,source_id) IN (SELECT * FROM unnest($2::text[],$6::text[])))::text AS loaded_records,
        (SELECT count(*) FROM mio_migration_generated_tombstones
          WHERE (owner_id,dedupe_key) IN (SELECT * FROM unnest($3::text[],$7::text[])))::text AS tombstone_rows,
        (SELECT count(*) FROM mio_migration_missing_references WHERE source_id=ANY($4::text[]))::text AS missing_reference_rows,
        (SELECT count(*) FROM mio_migration_deferred_records WHERE source_id=ANY($5::text[]))::text AS deferred_rows,
        (SELECT count(*) FROM mio_migration_record_mappings
          WHERE (kind,source_id) IN (SELECT * FROM unnest($2::text[],$6::text[]))
            AND target_history_id IS NOT NULL)::text AS generated_histories`,
      [
        plan.objects.map((object) => object.objectId),
        recordPairs.map((pair) => pair.kind),
        plan.tombstones.map((record) => record.ownerId),
        plan.missing.map((record) => record.sourceId),
        plan.deferred.map((record) => record.sourceId),
        recordPairs.map((pair) => pair.sourceId),
        plan.tombstones.map((record) => record.dedupeKey),
      ],
    )
  ).rows[0];
  if (!row) throw new Error('MIGRATION_TARGET_STATE_MISSING');
  return {
    registeredObjects: Number(row.registered_objects),
    loadedRecords: Number(row.loaded_records),
    tombstoneRows: Number(row.tombstone_rows),
    missingReferenceRows: Number(row.missing_reference_rows),
    deferredRows: Number(row.deferred_rows),
    generatedHistories: Number(row.generated_histories),
  };
}

export function reportFromPlan(
  plan: InventoryPlan,
  mode: MigrationReport['mode'],
  target: MigrationReport['target'],
): MigrationReport {
  return {
    formatVersion: 1,
    mode,
    snapshotFingerprint: plan.snapshotFingerprint,
    classificationFingerprint: inputHash({
      records: plan.counts.records,
      references: plan.counts.references,
      physicalObjects: plan.counts.objects,
      unreferenced: plan.unreferenced,
      missing: plan.missing.map(({ sourceId, objectId, path, ownerId }) => ({
        sourceId,
        objectId,
        path,
        ownerId,
      })),
      suppressed: plan.suppressed.map((item) => ({
        objectId: item.objectId,
        path: item.path,
        ownerId: item.ownerId,
        referenceCount: item.referenceIds.length,
      })),
      deferred: plan.deferred.map(({ sourceId, domain, reason }) => ({ sourceId, domain, reason })),
    }),
    records: plan.counts.records,
    references: plan.counts.references,
    physicalObjects: plan.counts.objects,
    reconciliation: {
      referencesClosed: true,
      physicalObjectsClosed: true,
      immediateUploads: plan.counts.immediateUploads,
    },
    unreferenced: plan.unreferenced,
    missing: plan.missing,
    suppressed: plan.suppressed.map((item) => ({
      objectId: item.objectId,
      path: item.path,
      ownerId: item.ownerId,
      referenceCount: item.referenceIds.length,
    })),
    deferred: plan.deferred.map(({ sourceId, domain, reason }) => ({ sourceId, domain, reason })),
    target,
  };
}

export async function applyAssetMigration(
  pool: Pool,
  transport: MigrationObjectTransport,
  plan: InventoryPlan,
  uploadsDirectory: string,
  priorDeferred: readonly DeferredRecord[] = [],
): Promise<ApplyResult> {
  const writes = await loadTarget(pool, transport, plan, uploadsDirectory, priorDeferred);
  return { report: reportFromPlan(plan, 'apply', await targetState(pool, plan)), writes };
}
