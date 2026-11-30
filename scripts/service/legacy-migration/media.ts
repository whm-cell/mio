import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { PoolClient } from 'pg';
import { MAX_ASSET_BYTES, waitForObjectHead } from '../../../src/assets/contracts.ts';
import { lockAssetOwner } from '../../../src/asset-library/references.ts';
import type { MigrationObjects } from './cos.ts';
import { openUpload } from './inventory.ts';
import {
  conflict,
  inMediaTransaction,
  MigrationError,
  priorMapping,
  writeDomainRow,
} from './ledger.ts';
import type { MigrationPlan } from './load-model.ts';

type LegacyAsset = MigrationPlan['assets'][number];
type Head = Awaited<ReturnType<MigrationObjects['head']>>;
interface UploadRow {
  readonly asset_id: string;
  readonly object_key: string;
  readonly source_digest: string;
  readonly size_bytes: string;
  readonly content_type: string;
  readonly sha256: string;
  readonly md5: string;
  readonly put_etag: string | null;
  readonly verified_etag: string | null;
}

export interface UploadProof {
  readonly key: string;
  readonly sourceId: string;
  readonly etag: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly uploaded: boolean;
}

async function locateUpload(
  client: PoolClient,
  asset: LegacyAsset,
  allocate = true,
): Promise<UploadRow> {
  const prior = (
    await client.query<UploadRow>('SELECT * FROM mio_legacy_migration_uploads WHERE source_id=$1', [
      asset.sourceId,
    ])
  ).rows[0];
  if (prior !== undefined) {
    if (
      prior.asset_id !== asset.id ||
      prior.source_digest !== asset.sourceDigest ||
      Number(prior.size_bytes) !== asset.sizeBytes ||
      prior.content_type !== asset.contentType ||
      prior.sha256 !== asset.sha256 ||
      prior.md5 !== asset.md5
    )
      conflict('storage_object', asset);
    return prior;
  }
  if (!allocate) conflict('storage_object', asset);

  if (
    !Number.isSafeInteger(asset.sizeBytes) ||
    asset.sizeBytes < 1 ||
    asset.sizeBytes > MAX_ASSET_BYTES ||
    !/^[0-9a-f]{64}$/.test(asset.sha256 ?? '') ||
    !/^[0-9a-f]{32}$/.test(asset.md5 ?? '')
  )
    throw new MigrationError('MIGRATION_FILE_PROOF_INVALID', 'storage_object', asset.sourceId);
  return (
    await client.query<UploadRow>(
      `INSERT INTO mio_legacy_migration_uploads
        (source_id,source_digest,asset_id,object_key,size_bytes,content_type,sha256,md5)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [
        asset.sourceId,
        asset.sourceDigest,
        asset.id,
        'mio/raw/' + asset.id + '/' + randomUUID(),
        asset.sizeBytes,
        asset.contentType,
        asset.sha256,
        asset.md5,
      ],
    )
  ).rows[0]!;
}

async function findObject(objects: MigrationObjects, key: string) {
  const signal = AbortSignal.timeout(15_000);
  try {
    return await waitForObjectHead(() => objects.head(key, signal), signal);
  } catch (error) {
    if (error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 404)
      return undefined;
    throw error;
  }
}

function assertHead(object: Head | undefined, intent: UploadRow, etag: string | null) {
  if (
    object === undefined ||
    object.size !== Number(intent.size_bytes) ||
    object.sha256 !== intent.sha256 ||
    object.contentType?.split(';', 1)[0]?.toLowerCase() !== intent.content_type.toLowerCase() ||
    !object.etag ||
    /[\x00-\x1f\x7f]/.test(object.etag) ||
    object.etag.length > 256 ||
    (etag !== null && object.etag !== etag)
  )
    throw new MigrationError('MIGRATION_COS_OBJECT_MISMATCH', 'storage_object', intent.asset_id);
  return object;
}

async function putOriginal(
  objects: MigrationObjects,
  asset: LegacyAsset,
  root: string,
  intent: UploadRow,
): Promise<string> {
  const { handle, size } = await openUpload(root, asset.relativePath);
  const sha256 = createHash('sha256');
  const md5 = createHash('md5');
  let bytes = 0;
  async function* verifiedBytes() {
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      bytes += chunk.length;
      if (bytes > asset.sizeBytes) throw new MigrationError('MIGRATION_UPLOAD_CHANGED');
      sha256.update(chunk);
      md5.update(chunk);
      yield chunk;
    }
    if (
      bytes !== asset.sizeBytes ||
      sha256.digest('hex') !== intent.sha256 ||
      md5.digest('hex') !== intent.md5
    )
      throw new MigrationError('MIGRATION_UPLOAD_CHANGED');
  }
  const stream = Readable.from(verifiedBytes(), { objectMode: false });
  try {
    if (size !== asset.sizeBytes) throw new MigrationError('MIGRATION_UPLOAD_CHANGED');
    return await objects.put(
      {
        key: intent.object_key,
        body: stream,
        sizeBytes: size,
        contentType: intent.content_type,
        md5: Buffer.from(intent.md5, 'hex').toString('base64'),
        sha256: intent.sha256,
      },
      AbortSignal.timeout(60_000),
    );
  } finally {
    stream.destroy();
    await handle.close();
  }
}

/** Freeze the direct raw target before PUT. An interrupted attempt always reconciles that exact key. */
export async function ensureUpload(
  client: PoolClient,
  asset: LegacyAsset,
  root: string,
  objects: MigrationObjects,
): Promise<UploadProof> {
  const intent = await locateUpload(client, asset);
  const key = intent.object_key;
  const previous = await findObject(objects, key);
  let uploaded = false;
  let etag = intent.verified_etag ?? intent.put_etag;
  if (previous === undefined && etag === null) {
    etag = await putOriginal(objects, asset, root, intent);
    await client.query('UPDATE mio_legacy_migration_uploads SET put_etag=$2 WHERE source_id=$1', [
      asset.sourceId,
      etag,
    ]);
    uploaded = true;
  }
  const head = assertHead(uploaded ? await findObject(objects, key) : previous, intent, etag);
  if (intent.verified_etag === null)
    await client.query(
      'UPDATE mio_legacy_migration_uploads SET verified_etag=$2 WHERE source_id=$1',
      [asset.sourceId, head.etag],
    );
  return {
    key,
    sourceId: asset.sourceId,
    etag: head.etag,
    sizeBytes: head.size,
    sha256: intent.sha256,
    uploaded,
  };
}

export async function registerAsset(
  client: PoolClient,
  asset: LegacyAsset,
  ownerId: string,
  proof: UploadProof | undefined,
  dramaSource: boolean,
): Promise<boolean> {
  return inMediaTransaction(client, async () => {
    const inserted = await writeDomainRow(client, 'storage_object', asset, async () => {
      if (!proof) throw new MigrationError('MIGRATION_FILE_PROOF_INVALID');
      await lockAssetOwner(client, ownerId);
      await client.query(
        `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,
          staging_key,raw_key,state,source_etag,created_at,expires_at,staging_deleted_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,'ready',$8,COALESCE($9,now()),now(),now())`,
        [
          asset.id,
          ownerId,
          asset.filename,
          asset.contentType,
          proof.sizeBytes,
          dramaSource ? 'mio/staging/' + asset.id : null,
          proof.key,
          proof.etag,
          asset.createdAt,
        ],
      );
    });
    for (const alias of asset.aliases)
      await writeDomainRow(client, 'asset_alias', { ...alias, id: asset.id }, async () => {});
    return inserted;
  });
}

export async function readRegisteredUpload(
  client: PoolClient,
  asset: LegacyAsset,
): Promise<UploadProof | undefined> {
  const prior = await priorMapping(client, 'storage_object', asset);
  if (prior === undefined) return undefined;
  if (prior !== asset.id) conflict('storage_object', asset);
  const proof = await locateUpload(client, asset, false);
  if (proof.verified_etag === null) conflict('storage_object', asset);
  return {
    key: proof.object_key,
    sourceId: asset.sourceId,
    etag: proof.verified_etag,
    sizeBytes: Number(proof.size_bytes),
    sha256: proof.sha256,
    uploaded: false,
  };
}
