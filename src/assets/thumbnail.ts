import sharp from 'sharp';

const THUMBNAIL_MAX_EDGE = 480;
const THUMBNAIL_WEBP_QUALITY = 80;
const THUMBNAIL_MAX_PIXELS = 64_000_000;
export const THUMBNAIL_MAX_SOURCE_BYTES = 32 * 1024 * 1024;

/** Inspect the container before decoding an untrusted upload as a static image. */
export async function createThumbnail(bytes: Uint8Array, contentType: string) {
  const image = sharp(bytes, { limitInputPixels: THUMBNAIL_MAX_PIXELS });
  const metadata = await image.metadata();
  if ('image/' + metadata.format !== contentType || (metadata.pages ?? 1) > 1)
    throw new Error('THUMBNAIL_SOURCE_INVALID');
  return image
    .autoOrient()
    .resize({
      width: THUMBNAIL_MAX_EDGE,
      height: THUMBNAIL_MAX_EDGE,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .webp({ quality: THUMBNAIL_WEBP_QUALITY })
    .toBuffer({ resolveWithObject: true });
}
