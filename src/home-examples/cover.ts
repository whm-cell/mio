import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createLogger } from '@mio/foundation/logging';
import type { MediaPool, AssetTransaction } from './contracts.ts';
import { validObjectETag, waitForObjectHead, type AssetObjectStore } from '../assets/contracts.ts';
import { mediaFormat } from '../assets/media-formats.ts';
import { createThumbnail, THUMBNAIL_MAX_SOURCE_BYTES } from '../assets/thumbnail.ts';
import { videoDerivatives, type VideoDerivative } from '../canvas/video-derivatives.ts';
import { requestPoster, type CoverMedia } from './cover-video.ts';

export type { CoverMedia };

const log = createLogger('app', 'home-example-cover');

export type CoverSource =
  { key: string; contentType: string; size: number; etag: string } | { bytes: Uint8Array };

/** Read the same active batches as the frozen snapshot, before releasing its transaction. */
export async function canvasCoverCandidates(
  client: AssetTransaction,
  ownerId: string,
  projectId: string,
): Promise<string[]> {
  const installed = await client.query<{ materials: boolean }>(
    `SELECT to_regclass('mio_materials') IS NOT NULL AND to_regclass('mio_material_groups') IS NOT NULL AS materials`,
  );
  const materials = installed.rows[0]!.materials
    ? `SELECT m.id,m.source_asset_id FROM mio_materials m JOIN mio_material_groups g
        ON g.id=m.group_id AND g.owner_id=m.owner_id AND g.state='ready'
        WHERE m.owner_id=$1 AND m.state='active'`
    : 'SELECT NULL::uuid AS id,NULL::uuid AS source_asset_id WHERE false';
  const { rows } = await client.query<{ id: string }>(
    `WITH nodes AS (
       SELECT n.canvas_id,n.node_id,n.current_result_id
       FROM mio_canvases c JOIN mio_canvas_nodes n ON n.owner_id=c.owner_id AND n.canvas_id=c.id
       WHERE c.owner_id=$1 AND c.project_id=$2 AND c.archived_at IS NULL
         AND NOT n.removed AND n.node_type IN ('image','video')
     ), cards AS (
       SELECT n.canvas_id,r.asset_id,r.material_id,r.granted_asset_id,b.list_order,r.output_index
       FROM nodes n JOIN mio_canvas_results selected ON selected.id=n.current_result_id
         AND selected.owner_id=$1 AND selected.canvas_id=n.canvas_id AND selected.node_id=n.node_id
       JOIN mio_canvas_result_batches b ON b.id=selected.batch_id AND b.owner_id=$1
         AND b.canvas_id=n.canvas_id AND b.node_id=n.node_id
       JOIN mio_canvas_results r ON r.owner_id=$1 AND r.canvas_id=n.canvas_id
         AND r.node_id=n.node_id AND r.batch_id=b.id
       WHERE n.current_result_id IS NOT NULL
       UNION ALL
       SELECT n.canvas_id,i.asset_id,i.material_id,i.granted_asset_id,NULL,NULL
       FROM nodes n JOIN mio_canvas_inputs i ON i.owner_id=$1 AND i.canvas_id=n.canvas_id AND i.node_id=n.node_id
     )
     SELECT a.id FROM cards c
     LEFT JOIN (${materials}) m ON m.id=c.material_id
     LEFT JOIN mio_canvas_granted_assets g ON g.owner_id=$1 AND g.canvas_id=c.canvas_id
       AND g.asset_id=c.granted_asset_id
     JOIN mio_assets a ON a.id=COALESCE(c.asset_id,m.source_asset_id,g.asset_id)
       AND a.owner_id=COALESCE(g.source_owner_id,$1)
     WHERE a.state='ready' AND a.raw_key IS NOT NULL AND a.content_type~*'^(image|video)/'
       AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects gc WHERE gc.object_key=a.raw_key
         AND gc.state IN ('pending','deleting','deleted'))
     ORDER BY c.list_order DESC NULLS LAST,c.output_index ASC,a.created_at DESC,a.id`,
    [ownerId, projectId],
  );
  return [...new Set(rows.map((row) => row.id))];
}

interface Candidate {
  id: string;
  owner_id: string;
  raw_key: string;
  content_type: string;
  size: number;
  thumbnail_key: string | null;
  thumbnail_size: number | null;
}

function missingObject(error: unknown) {
  if ((error as { statusCode?: number })?.statusCode !== HTTP_STATUS.NOT_FOUND) throw error;
  return null;
}

export async function previewHead(
  objects: AssetObjectStore,
  key: string,
  size: number,
  signal: AbortSignal,
  media: 'image' | 'video' = 'image',
) {
  const head = await waitForObjectHead(() => objects.head(key, signal), signal).catch(
    missingObject,
  );
  if (
    head?.size === size &&
    validObjectETag(head.etag) &&
    !(media === 'image'
      ? head.contentType?.toLowerCase().startsWith('video/')
      : head.contentType?.toLowerCase().startsWith('image/'))
  )
    return head;
}

async function imageCover(
  objects: AssetObjectStore,
  image: Candidate,
): Promise<CoverSource | null> {
  const signal = AbortSignal.timeout(15_000);
  if (image.thumbnail_key && image.thumbnail_size !== null) {
    const head = await previewHead(objects, image.thumbnail_key, image.thumbnail_size, signal);
    if (head)
      return {
        key: image.thumbnail_key,
        contentType: 'image/webp',
        size: head.size,
        etag: head.etag,
      };
  }
  if (
    !objects.readImage ||
    image.size > THUMBNAIL_MAX_SOURCE_BYTES ||
    mediaFormat(image.content_type)?.previewMode !== 'thumbnail'
  )
    return null;
  const original = await previewHead(objects, image.raw_key, image.size, signal);
  if (!original) return null;
  const bytes = await objects
    .readImage(image.raw_key, original.etag, image.size, signal)
    .catch(missingObject);
  if (!bytes) return null;
  // Decoder errors are local to this candidate. Database and storage failures still stop publication.
  return createThumbnail(bytes, image.content_type).then(
    ({ data }) => ({ bytes: data }),
    () => {
      log.warn('HOME_EXAMPLE_IMAGE_UNDECODABLE');
      return null;
    },
  );
}

async function staticFrame(objects: AssetObjectStore, files: readonly VideoDerivative[]) {
  for (const { role, key, contentType, size, etag } of files) {
    if (role === 'preview') continue;
    const head = await previewHead(objects, key, size, AbortSignal.timeout(15_000));
    if (head?.etag === etag) return { key, contentType, size, etag };
  }
  return null;
}

/** Do storage and compute work only after the snapshot transaction has finished. */
export async function prepareCover(
  pool: MediaPool,
  objects: AssetObjectStore,
  ids: readonly string[],
  media?: CoverMedia,
): Promise<CoverSource | null> {
  if (!ids.length) return null;
  const { rows } = await pool.query<Candidate>(
    `SELECT a.id,a.owner_id,a.raw_key,lower(a.content_type) AS content_type,a.size_bytes::int AS size,
       t.thumbnail_key,t.size_bytes::int AS thumbnail_size
     FROM unnest($1::uuid[]) WITH ORDINALITY AS c(id,ordinal)
     JOIN mio_assets a ON a.id=c.id AND a.state='ready' AND a.raw_key IS NOT NULL
     LEFT JOIN mio_asset_thumbnails t ON t.owner_id=a.owner_id AND t.asset_id=a.id
       AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=t.thumbnail_key
         AND g.state IN ('pending','deleting','deleted'))
     WHERE a.content_type~*'^(image|video)/' AND NOT EXISTS(
       SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=a.raw_key
         AND g.state IN ('pending','deleting','deleted'))
     ORDER BY c.ordinal`,
    [ids],
  );
  let files: Map<string, VideoDerivative[]> | undefined;
  for (const row of rows) {
    if (row.content_type.startsWith('image/')) {
      const image = await imageCover(objects, row);
      if (image) return image;
      continue;
    }
    if (!files) {
      const videos = rows
        .filter((item) => item.content_type.startsWith('video/'))
        .map((item) => item.id);
      files = Map.groupBy(await videoDerivatives(pool, videos), (file) => file.sourceId);
    }
    const frame = await staticFrame(objects, files.get(row.id) ?? []);
    if (frame) return frame;
    if (media) {
      const ready = await requestPoster(pool, media, row.owner_id, row.id);
      media = undefined; // One bounded compute admission for the whole search.
      if (ready) {
        const generated = await staticFrame(objects, await videoDerivatives(pool, [row.id]));
        if (generated) return generated;
      }
    }
  }
  return null;
}
