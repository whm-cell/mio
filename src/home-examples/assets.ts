import type { MediaPool, AssetTransaction } from './contracts.ts';
import { createId } from '@mio/foundation/identifiers';
import { sha256Bytes } from '@mio/foundation/hash';
import { handoffAssetBootstrap } from '../asset-library/references.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { previewHead, type CoverSource } from './cover.ts';
import { videoDerivatives } from '../canvas/video-derivatives.ts';
import type { ProjectSnapshot } from './contracts.ts';

const COPY_CONCURRENCY = 8;
interface Source {
  id: string;
  filename: string;
  contentType: string;
  key: string;
  size: number;
  thumbnail: string | null;
  thumbnailSize: number;
  width: number;
  height: number;
}
interface Target {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  key: string;
  etag?: string;
}
interface Transfer {
  source: CoverSource | { key: string; contentType: string; size: number };
  target: string;
  asset?: Target;
}

export async function planCopies(
  pool: MediaPool,
  objects: AssetObjectStore,
  snapshot: ProjectSnapshot,
  cover: CoverSource | null,
  canvas: boolean,
) {
  const { rows } = await pool.query<Source>(
    `SELECT a.id,a.filename,a.content_type AS "contentType",a.raw_key AS key,a.size_bytes::int AS size,
     t.thumbnail_key AS thumbnail,t.size_bytes::int AS "thumbnailSize",t.width,t.height
   FROM unnest($1::uuid[],$2::text[]) s(id,owner_id)
   JOIN mio_assets a USING(id,owner_id)
   LEFT JOIN mio_asset_thumbnails t ON t.asset_id=a.id AND t.owner_id=a.owner_id
     AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=t.thumbnail_key AND g.state IN ('pending','deleting','deleted'))
   WHERE a.state='ready' AND a.raw_key IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=a.raw_key AND g.state IN ('pending','deleting','deleted'))`,
    [[...snapshot.assets.keys()], [...snapshot.assets.values()]],
  );
  if (rows.length !== snapshot.assets.size) throw new Error('EXAMPLE_SOURCE_ASSET_UNAVAILABLE');
  const transfers: Transfer[] = [];
  const targets: Target[] = [];
  const thumbnails: { id: string; key: string; size: number; width: number; height: number }[] = [];
  const derivatives: { id: string; role: string; video: string }[] = [];
  const ids = new Map<string, string>();
  function add(filename: string, source: Transfer['source']) {
    const id = createId();
    const key = `mio/raw/${id}/${createId()}`;
    const asset: Target = {
      id,
      key,
      filename,
      contentType: 'bytes' in source ? 'image/webp' : source.contentType,
      size: 'bytes' in source ? source.bytes.length : source.size,
    };
    targets.push(asset);
    transfers.push({ source, target: key, asset });
    return id;
  }
  const videos = canvas
    ? rows.filter((row) => row.contentType.startsWith('video/')).map((row) => row.id)
    : [];
  const files = await videoDerivatives(pool, videos);
  // Optional previews can outlive their objects. Only enqueue confirmed sources for copying.
  const previews = [
    ...rows.flatMap((row) =>
      row.thumbnail
        ? [{ key: row.thumbnail, size: row.thumbnailSize, contentType: 'image/webp' }]
        : [],
    ),
    ...files,
  ];
  const available = new Map<string, string>();
  for (let start = 0; start < previews.length; start += COPY_CONCURRENCY) {
    await Promise.all(
      previews.slice(start, start + COPY_CONCURRENCY).map(async (file) => {
        const head = await previewHead(
          objects,
          file.key,
          file.size,
          AbortSignal.timeout(15_000),
          file.contentType.startsWith('video/') ? 'video' : 'image',
        );
        if (head) available.set(file.key, head.etag);
      }),
    );
  }
  for (const row of rows) {
    const id = add(row.filename, row);
    ids.set(row.id, id);
    if (row.thumbnail && available.has(row.thumbnail)) {
      const key = `mio/thumbnails/${id}.webp`;
      thumbnails.push({ id, key, size: row.thumbnailSize, width: row.width, height: row.height });
      transfers.push({
        source: {
          key: row.thumbnail,
          etag: available.get(row.thumbnail)!,
          contentType: 'image/webp',
          size: row.thumbnailSize,
        },
        target: key,
      });
    }
  }
  if (videos.length) {
    const seen = new Set<string>();
    for (const file of files) {
      if (available.get(file.key) !== file.etag) continue;
      const position = file.sourceId + '/' + file.role;
      if (seen.has(position)) continue;
      seen.add(position);
      const id = ids.get(file.assetId) ?? add(file.role, file);
      ids.set(file.assetId, id);
      derivatives.push({ id, role: file.role, video: ids.get(file.sourceId)! });
    }
  }
  const coverId = cover ? add('cover', cover) : null;
  async function register(client: AssetTransaction, owner: string) {
    if (!targets.length) return;
    await client.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at,staging_deleted_at)
   SELECT id,$1,filename,"contentType",size,'mio/staging/'||id::text,key,'ready',etag,now(),now()
   FROM jsonb_to_recordset($2) AS a(id uuid,filename text,"contentType" text,size bigint,key text,etag text)`,
      [owner, JSON.stringify(targets)],
    );
    if (thumbnails.length)
      await client.query(
        `INSERT INTO mio_asset_thumbnails(asset_id,owner_id,thumbnail_key,content_type,size_bytes,width,height)
   SELECT id,$1,key,'image/webp',size,width,height FROM jsonb_to_recordset($2) AS t(id uuid,key text,size bigint,width int,height int)`,
        [owner, JSON.stringify(thumbnails)],
      );
    if (derivatives.length)
      await client.query(
        `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
   SELECT $1,id,'canvas_video_'||role,video FROM jsonb_to_recordset($2) AS d(id uuid,role text,video text)`,
        [owner, JSON.stringify(derivatives)],
      );
  }
  function handoff(client: AssetTransaction, owner: string) {
    return handoffAssetBootstrap(
      client,
      owner,
      targets.map((t) => t.id),
      { ownerLocked: true },
    );
  }
  return { ids, coverId, transfers, register, handoff };
}

async function transfer(
  objects: AssetObjectStore,
  { source, target, asset }: Transfer,
  written: string[],
) {
  const signal = AbortSignal.timeout(60_000);
  if ('bytes' in source) {
    const digest = sha256Bytes(source.bytes);
    written.push(target);
    const receipt = await objects.putImage!(
      target,
      source.bytes,
      'webp',
      digest,
      signal,
      'private',
    );
    if (
      receipt.key !== target ||
      receipt.sha256 !== digest ||
      receipt.sizeBytes !== source.bytes.length ||
      receipt.contentType !== 'image/webp'
    )
      throw new Error('EXAMPLE_COVER_INVALID');
    asset!.etag = receipt.etag;
    return;
  }
  const info = 'etag' in source ? source : await objects.head(source.key, signal);
  if (info.size !== source.size) throw new Error('EXAMPLE_SOURCE_SIZE_CHANGED');
  written.push(target);
  const result = await objects.copy(source.key, target, info.etag, 'private', {
    signal,
    contentType: source.contentType,
  });
  if (asset) asset.etag = result?.etag ?? (await objects.head(target, signal)).etag;
}

// Stop admitting work on the first error and drain in-flight copies before compensating.
export async function withCopies<T>(
  objects: AssetObjectStore,
  transfers: Transfer[],
  commit: () => Promise<T>,
  job?: { pool: MediaPool; id: string },
) {
  const written: string[] = [];
  let next = 0;
  async function copyNext() {
    while (next < transfers.length) {
      const current = transfers[next++]!;
      try {
        await transfer(objects, current, written);
      } catch (error) {
        next = transfers.length;
        throw error;
      }
    }
  }
  const workers = Array.from({ length: Math.min(COPY_CONCURRENCY, transfers.length) }, copyNext);
  let committing = false;
  try {
    await Promise.all(workers);
    committing = true;
    return await commit();
  } catch (error) {
    await Promise.allSettled(workers);
    // A lost COMMIT response is not proof of rollback. Wait for the job row to settle first.
    if (committing && job) {
      const saved = await job.pool.query(
        'SELECT status FROM mio_home_example_jobs WHERE id=$1 FOR UPDATE',
        [job.id],
      );
      if (saved.rows[0]?.status === 'succeeded') throw error;
    }
    const failures: unknown[] = [];
    for (const key of written) {
      try {
        await objects.delete(key, AbortSignal.timeout(15_000));
      } catch (failure) {
        failures.push(failure);
      }
    }
    if (failures.length) throw new AggregateError([error, ...failures], 'EXAMPLE_CLEANUP_FAILED');
    throw error;
  }
}
