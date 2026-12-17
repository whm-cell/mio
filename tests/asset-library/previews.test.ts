import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { libraryFixture } from './fixture.ts';

it('separates original/download and registered derivative previews without adding history or reading bytes', async () => {
  const f = await libraryFixture(true);
  const assetId = await f.asset(f.ownerId, 'video/mp4');
  const result = await f.history({
    assetId,
    mediaType: 'video',
    width: 1920,
    height: 1080,
    durationSeconds: 12.5,
  });
  const jobId = randomUUID(),
    requestId = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_media_jobs(id,owner_id,request_id,request_hash,operation,parameters,inputs,
    profile,state,attempt,attempt_id,command_id)
    VALUES($1,$2,$3,'fixture','video.derivatives','{"profile":"ordinary"}',$4,'standard-media','succeeded',1,$5,$6)`,
    [jobId, f.ownerId, requestId, JSON.stringify([{ assetId }]), randomUUID(), randomUUID()],
  );
  await f.pool.query(
    `INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile,request_id,job_id)
    VALUES($1,$2,'ordinary',$3,$4)`,
    [assetId, f.ownerId, requestId, jobId],
  );
  const keys = new Map<string, string>();
  for (const [ordinal, role, name, contentType] of [
    [0, 'poster', 'poster.webp', 'image/webp'],
    [1, 'preview', 'preview.mp4', 'video/mp4'],
    [2, 'hls', 'master.m3u8', 'application/vnd.apple.mpegurl'],
    [3, 'hls', 'variant.m3u8', 'application/vnd.apple.mpegurl'],
  ] as const) {
    const id = randomUUID(),
      key = `mio/media/${jobId}/${name}`;
    keys.set(name, key);
    await f.pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,
      state,expires_at,asset_kind,storage_class) VALUES($1,$2,$3,$4,42,NULL,$5,'ready',now(),'derived','internal')`,
      [id, f.ownerId, name, contentType, key],
    );
    await f.pool.query(
      `INSERT INTO mio_media_files(asset_id,job_id,name,role,object_key,size_bytes,etag,sha256,content_type,ordinal)
      VALUES($1,$2,$3,$4,$5,42,'etag','sha256',$6,$7)`,
      [id, jobId, name, role, key, contentType, ordinal],
    );
  }
  const resolve = () =>
    f.call('/api/v1/assets/resolve', { assetIds: [assetId] }).then((response) => response.json());
  const fastJob = randomUUID(),
    fastAsset = randomUUID(),
    fastRequest = randomUUID();
  const fastKey = `mio/media/${fastJob}/poster.jpg`;
  await f.pool.query(
    `INSERT INTO mio_media_jobs(id,owner_id,request_id,request_hash,operation,parameters,inputs,
    profile,state,attempt,attempt_id,command_id)
    VALUES($1,$2,$3,'fixture','video.derivatives','{"profile":"poster"}',$4,'standard-media','succeeded',1,$5,$6)`,
    [fastJob, f.ownerId, fastRequest, JSON.stringify([{ assetId }]), randomUUID(), randomUUID()],
  );
  await f.pool.query(
    `INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile,request_id,job_id)
    VALUES($1,$2,'poster',$3,$4)`,
    [assetId, f.ownerId, fastRequest, fastJob],
  );
  await f.pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,raw_key,state,expires_at,asset_kind,storage_class)
    VALUES($1,$2,'poster.jpg','image/jpeg',42,$3,'ready',now(),'derived','internal')`,
    [fastAsset, f.ownerId, fastKey],
  );
  await f.pool.query(
    `INSERT INTO mio_media_files(asset_id,job_id,name,role,object_key,size_bytes,etag,sha256,content_type,ordinal)
    VALUES($1,$2,'poster.jpg','poster',$3,42,'etag','sha256','image/jpeg',0)`,
    [fastAsset, fastJob, fastKey],
  );
  await f.pool.query("UPDATE mio_media_jobs SET state='running' WHERE id=$1", [jobId]);
  expect((await resolve()).assets[0]).toMatchObject({
    posterUrl: expect.stringContaining(fastKey),
    previewVideoUrl: null,
    hlsUrl: null,
  });
  await f.pool.query("UPDATE mio_media_jobs SET state='succeeded' WHERE id=$1", [jobId]);
  const preview = (await resolve()).assets[0];
  expect(preview).toMatchObject({
    assetId,
    available: true,
    width: 1920,
    height: 1080,
    durationSeconds: 12.5,
    thumbnailUrl: null,
    expiresIn: 600,
    hlsUrl: `/api/v1/compute/media/${jobId}/hls`,
  });
  expect(preview.originalUrl).toContain(`/mio/raw/${assetId}/`);
  expect(preview.originalUrl).toContain('inline=');
  expect(preview.downloadUrl).toContain('attachment=');
  expect(preview.posterUrl).toContain(fastKey);
  await f.pool.query("UPDATE mio_media_jobs SET state='failed' WHERE id=$1", [fastJob]);
  expect((await resolve()).assets[0].posterUrl).toContain(keys.get('poster.webp'));
  expect(preview.previewVideoUrl).toContain(keys.get('preview.mp4'));
  expect(
    (await f.service.history(f.actor, { limit: 100, mediaType: null, cursor: null })).items.map(
      (item) => item.historyId,
    ),
  ).toEqual([result.historyId]);
  await f.pool.query("UPDATE mio_media_jobs SET state='failed' WHERE id=$1", [jobId]);
  expect((await resolve()).assets[0]).toMatchObject({
    available: true,
    posterUrl: null,
    previewVideoUrl: null,
    hlsUrl: null,
  });
  expect((await resolve()).assets[0].downloadUrl).toContain('attachment=');

  await f.pool.query("UPDATE mio_media_jobs SET state='succeeded' WHERE id=$1", [jobId]);
  await f.service.deleteHistory(f.actor, {
    requestId: randomUUID(),
    historyIds: [result.historyId],
  });
  const recycled = (await (await f.call('/api/v1/recycle-bin')).json()).items[0];
  expect(recycled).toMatchObject({
    mediaType: 'video',
    assetId,
    available: true,
    preview: {
      posterUrl: expect.stringContaining(keys.get('poster.webp')!),
      previewVideoUrl: expect.stringContaining(keys.get('preview.mp4')!),
      durationSeconds: 12.5,
    },
  });
  expect(recycled.preview).not.toHaveProperty('downloadUrl');
  expect(recycled.preview).not.toHaveProperty('hlsUrl');
});
