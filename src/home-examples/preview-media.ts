import { sha256Utf8 } from '@mio/foundation/hash';
import type { MediaType } from '../asset-library/contracts.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { HOME_EXAMPLE_OWNER_ID as system, type AssetTransaction, type Slot } from './contracts.ts';

interface PreviewAsset {
  id: string;
  raw_key: string;
  content_type: string;
  thumbnail_key: string | null;
  poster_key: string | null;
  poster_type: string | null;
}

interface PreviewMedia {
  id: string;
  type: MediaType;
  url: string;
  thumbnailUrl: string | null;
  posterUrl: string | null;
  expiresIn: 600;
}

// Publication rewrites structured media references, but preserves literal IDs in author text.
export function previewText(value: string) {
  return value.replaceAll(system, '…').replace(/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/gi, '…');
}

// Canvas clients require v4-shaped references even when a renewal must reproduce the same ID.
function mediaId(slot: Slot, revision: number, asset: string) {
  const hex = sha256Utf8(`${slot}:${revision}:${asset}`);
  const variant = ((Number.parseInt(hex[16]!, 16) & 3) | 8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export async function previewMedia(
  client: AssetTransaction,
  objects: AssetObjectStore,
  slot: Slot,
  revision: number,
  ids: readonly (string | null | undefined)[],
) {
  const sign = objects.originalUrl;
  if (!sign) throw new Error('HOME_EXAMPLES_UNAVAILABLE');
  const { rows } = await client.query<PreviewAsset>(
    `SELECT a.id,a.raw_key,a.content_type,t.thumbnail_key,
       p.raw_key AS poster_key,p.content_type AS poster_type
     FROM mio_assets a
     LEFT JOIN mio_asset_thumbnails t ON t.owner_id=a.owner_id AND t.asset_id=a.id
       AND lower(a.content_type) LIKE 'image/%'
       AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=t.thumbnail_key
         AND g.state IN ('pending','deleting','deleted'))
     LEFT JOIN LATERAL (
       SELECT d.raw_key,d.content_type FROM mio_asset_holders h
       JOIN mio_assets d ON d.owner_id=h.owner_id AND d.id=h.asset_id
       WHERE lower(a.content_type) LIKE 'video/%' AND h.owner_id=a.owner_id AND h.holder_id=a.id::text
         AND h.holder_type IN ('canvas_video_poster','canvas_video_thumbnail')
         AND d.state='ready' AND d.raw_key IS NOT NULL AND lower(d.content_type) LIKE 'image/%'
         AND lower(d.raw_key) NOT LIKE '%.mp4'
         AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=d.raw_key
           AND g.state IN ('pending','deleting','deleted'))
       ORDER BY (h.holder_type='canvas_video_poster') DESC,d.id LIMIT 1
     ) p ON true
     WHERE a.owner_id=$1 AND a.id=ANY($2::uuid[]) AND a.state='ready' AND a.raw_key IS NOT NULL
       AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=a.raw_key
         AND g.state IN ('pending','deleting','deleted'))`,
    [system, [...new Set(ids.filter(Boolean))]],
  );
  const available = new Map(rows.map((row) => [row.id, row]));
  const references = new Map<string, string>();
  const media: PreviewMedia[] = [];

  // Sign once, in projection order, only for references actually emitted in this response.
  const reference = (asset: string | null | undefined, type: MediaType) => {
    if (!asset) return null;
    const row = available.get(asset);
    if (!row?.content_type.toLowerCase().startsWith(type + '/')) return null;
    const prior = references.get(asset);
    if (prior) return prior;
    const id = mediaId(slot, revision, asset);
    media.push({
      id,
      type,
      url: sign(row.raw_key, row.content_type),
      thumbnailUrl: row.thumbnail_key ? sign(row.thumbnail_key, 'image/webp') : null,
      posterUrl: row.poster_key ? sign(row.poster_key, row.poster_type!) : null,
      expiresIn: 600,
    });
    references.set(asset, id);
    return id;
  };
  return { reference, media };
}
