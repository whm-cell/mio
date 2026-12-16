import sharp from 'sharp';
import { expect, it } from 'vitest';
import { uploadsFixture } from '../asset-library/uploads-fixture.ts';
import { createThumbnail, THUMBNAIL_MAX_SOURCE_BYTES } from '../../src/assets/thumbnail.ts';

const largeImage = () =>
  sharp({ create: { width: 1200, height: 600, channels: 3, background: '#48a' } })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();

it('skips animated WebP instead of publishing the first frame as a static thumbnail', async () => {
  const pixels = Buffer.concat([Buffer.alloc(12), Buffer.alloc(12, 255)]);
  const bytes = await sharp(pixels, { raw: { width: 2, height: 4, channels: 3, pageHeight: 2 } })
    .webp()
    .toBuffer();
  expect((await sharp(bytes).metadata()).pages).toBe(2);
  await expect(createThumbnail(bytes, 'image/webp')).rejects.toThrow('THUMBNAIL_SOURCE_INVALID');
});

async function upload(
  f: Awaited<ReturnType<typeof uploadsFixture>>,
  bytes: Buffer,
  size = bytes.length,
  contentType = 'image/jpeg',
) {
  const response = await f.genericCall('/uploads', {
    filename: 'original.' + contentType.slice(6),
    contentType,
    size,
  });
  expect(response.status).toBe(201);
  const receipt = await response.json();
  f.stage(receipt, bytes, contentType, { size });
  const complete = () => f.genericCall('/' + receipt.assetId + '/complete', {});
  const first = await complete();
  expect(await first.json()).toMatchObject({
    status: 'ready',
    downloadUrl: expect.stringContaining('mio/raw/'),
  });
  expect((await complete()).status).toBe(200);
  await f.history({ assetId: receipt.assetId });
  return receipt.assetId as string;
}

it('publishes WebP for TIFF and still GIF while skipping animated GIF and unsupported decoders', async () => {
  const f = await uploadsFixture();
  const still = sharp({ create: { width: 8, height: 6, channels: 3, background: '#48a' } });
  for (const format of ['tiff', 'gif'] as const) {
    const bytes = await still.clone().toFormat(format).toBuffer();
    const id = await upload(f, bytes, bytes.length, 'image/' + format);
    const key = `mio/thumbnails/${id}.webp`;
    expect(await sharp(f.stored.get(key)!.bytes).metadata()).toMatchObject({
      width: 8,
      height: 6,
      format: 'webp',
    });
    const { assets } = await (await f.call('/api/v1/assets/resolve', { assetIds: [id] })).json();
    expect(assets[0].thumbnailUrl).toContain(key);
  }
  const animated = await sharp(Buffer.concat([Buffer.alloc(12), Buffer.alloc(12, 255)]), {
    raw: { width: 2, height: 4, channels: 3, pageHeight: 2 },
  })
    .gif()
    .toBuffer();
  expect((await sharp(animated).metadata()).pages).toBe(2);
  const skipped = [await upload(f, animated, animated.length, 'image/gif')];
  expect(f.objects.readImage).toHaveBeenCalledTimes(3);
  for (const mime of ['image/heic', 'image/heif', 'image/bmp'])
    skipped.push(await upload(f, Buffer.from('unused'), 6, mime));
  expect(f.objects.readImage).toHaveBeenCalledTimes(3);
  expect(f.objects.putImage).toHaveBeenCalledTimes(2);
  const { assets } = await (await f.call('/api/v1/assets/resolve', { assetIds: skipped })).json();
  expect(assets).toMatchObject(
    skipped.map((assetId) => ({ assetId, available: true, thumbnailUrl: null })),
  );
});

it('publishes one oriented 480px WebP per direct upload and signs only the live owner thumbnail', async () => {
  const f = await uploadsFixture();
  const bytes = await largeImage();
  const assetId = await upload(f, bytes);
  const key = `mio/thumbnails/${assetId}.webp`;
  expect(f.objects.readImage).toHaveBeenCalledOnce();
  expect(f.objects.putImage).toHaveBeenCalledOnce();
  const thumb = f.stored.get(key)!;
  expect(await sharp(thumb.bytes).metadata()).toMatchObject({
    width: 240,
    height: 480,
    format: 'webp',
  });
  expect((await f.pool.query('SELECT * FROM mio_asset_thumbnails')).rows).toEqual([
    expect.objectContaining({
      asset_id: assetId,
      owner_id: f.ownerId,
      thumbnail_key: key,
      width: 240,
      height: 480,
      content_type: 'image/webp',
      size_bytes: String(thumb.size),
    }),
  ]);
  const old = await f.history();
  const resolve = async () =>
    (
      await (
        await f.call('/api/v1/assets/resolve', { assetIds: [assetId, old.input.assetId] })
      ).json()
    ).assets;
  const [current, legacy] = await resolve();
  expect(current).toMatchObject({
    expiresIn: 600,
    thumbnailUrl: expect.stringContaining(key + '?inline=image%2Fwebp'),
    originalUrl: expect.stringContaining('/mio/raw/' + assetId + '/'),
    downloadUrl: expect.stringContaining('attachment='),
  });
  expect(legacy.thumbnailUrl).toBeNull();
  expect((await f.store.derivativePreviews(f.otherId, [assetId])).size).toBe(0);
  await f.pool.query("UPDATE mio_asset_gc_objects SET state='pending' WHERE object_key=$1", [key]);
  expect((await resolve())[0].thumbnailUrl).toBeNull();
});

it.each(['oversize', 'decode', 'put', 'digest', 'etag', 'registration'] as const)(
  'preserves the ready original without a false thumbnail after %s',
  async (fault) => {
    const f = await uploadsFixture();
    const bytes = fault === 'decode' ? Buffer.from('bad') : await largeImage();
    if (fault === 'registration')
      await f.pool.query(`
    CREATE FUNCTION reject_thumbnail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'thumbnail registration failed'; END $$;
    CREATE TRIGGER reject_thumbnail BEFORE INSERT ON mio_asset_thumbnails FOR EACH ROW EXECUTE FUNCTION reject_thumbnail()`);
    const put = f.objects.putImage.getMockImplementation()!;
    f.objects.putImage.mockImplementation(async (...args) => {
      const receipt = await put(...args);
      if (fault === 'put') throw new Error('lost acknowledgement');
      if (fault === 'digest') return { ...receipt, sha256: '0'.repeat(64) };
      return fault === 'etag' ? { ...receipt, etag: 'bad etag' } : receipt;
    });
    const assetId = await upload(
      f,
      bytes,
      fault === 'oversize' ? THUMBNAIL_MAX_SOURCE_BYTES + 1 : bytes.length,
    );
    expect(f.objects.readImage).toHaveBeenCalledTimes(fault === 'oversize' ? 0 : 1);
    const attempted = !['oversize', 'decode'].includes(fault);
    expect(f.objects.putImage).toHaveBeenCalledTimes(attempted ? 1 : 0);
    expect((await f.pool.query('SELECT * FROM mio_asset_thumbnails')).rowCount).toBe(0);
    const preview = (await (await f.call('/api/v1/assets/resolve', { assetIds: [assetId] })).json())
      .assets[0];
    expect(preview).toMatchObject({
      available: true,
      thumbnailUrl: null,
      originalUrl: expect.stringContaining('mio/raw/'),
    });
    if (attempted)
      expect(
        (
          await f.pool.query('SELECT state FROM mio_asset_gc_objects WHERE object_key=$1', [
            `mio/thumbnails/${assetId}.webp`,
          ])
        ).rows,
      ).toEqual([{ state: 'pending' }]);
  },
);
