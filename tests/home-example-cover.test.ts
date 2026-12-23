import { randomUUID } from 'node:crypto';
import { mediaObjectPrefix } from '@mio/compute-contracts';
import { sha256Bytes } from '@mio/foundation/hash';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { videoDerivatives } from '../src/canvas/video-derivatives.ts';
import { MediaStore } from '../src/compute/media/store.ts';
import {
  canvasCoverCandidates,
  prepareCover,
  type CoverMedia,
} from '../src/home-examples/cover.ts';
import { libraryFixture } from './asset-library/fixture.ts';

async function fixture(compute = false) {
  const f = await libraryFixture(compute);
  const first = (await f.canvas()).id;
  const { project_id: project } = (
    await f.pool.query<{ project_id: string }>('SELECT project_id FROM mio_canvases WHERE id=$1', [
      first,
    ])
  ).rows[0]!;
  const candidates = () =>
    f.transaction((client) => canvasCoverCandidates(client, f.ownerId, project));
  const contents = new Map<string, Buffer>();
  const head = vi.fn(async (key: string) => {
    const data = contents.get(key);
    if (!data) throw Object.assign(new Error('MISSING'), { statusCode: 404 });
    return { size: data.length, etag: sha256Bytes(data) };
  });
  const readImage = vi.fn(async (key: string, etag: string, size: number) => {
    const data = contents.get(key)!;
    expect(sha256Bytes(data)).toBe(etag);
    expect(data.length).toBe(size);
    return data;
  });
  async function image(bytes: Buffer) {
    const id = await f.asset();
    const { rows } = await f.pool.query<{ raw_key: string }>(
      'UPDATE mio_assets SET size_bytes=$2 WHERE id=$1 RETURNING raw_key',
      [id, bytes.length],
    );
    contents.set(rows[0]!.raw_key, bytes);
    return id;
  }
  return {
    ...f,
    first,
    project,
    candidates,
    image,
    contents,
    objects: { ...f.objects, head, readImage },
  };
}

it('ignores text, empty, removed and archived canvases and never uses raw video as an image', async () => {
  const f = await fixture();
  expect(await f.candidates()).toEqual([]);
  const archived = randomUUID();
  const video = await f.asset(f.ownerId, 'video/mp4');
  const image = await f.asset();
  await f.pool.query(
    `INSERT INTO mio_canvases(id,owner_id,project_id,title,document,archived_at)
      VALUES($1,$2,$3,'archived','{}',now())`,
    [archived, f.ownerId, f.project],
  );
  await f.pool.query(
    `INSERT INTO mio_canvas_nodes(owner_id,canvas_id,node_id,node_type,removed) VALUES
      ($1,$2,'text','text',false),($1,$2,'gone','image',true),($1,$3,'image','image',false)`,
    [f.ownerId, f.first, archived],
  );
  await f.pool.query(
    `INSERT INTO mio_canvas_inputs(owner_id,canvas_id,node_id,position_id,position_order,asset_id)
      SELECT owner_id,canvas_id,node_id,node_id,0,$1 FROM mio_canvas_nodes`,
    [image],
  );
  expect(await prepareCover(f.pool, f.objects, await f.candidates())).toBeNull();
  await f.pool.query(
    "INSERT INTO mio_canvas_nodes(owner_id,canvas_id,node_id,node_type) VALUES($1,$2,'v','video')",
    [f.ownerId, f.first],
  );
  await f.pool.query(
    `INSERT INTO mio_canvas_inputs(owner_id,canvas_id,node_id,position_id,position_order,asset_id)
      VALUES($1,$2,'v','v',1,$3)`,
    [f.ownerId, f.first, video],
  );
  expect(await f.candidates()).toEqual([video]);
  expect(await prepareCover(f.pool, f.objects, await f.candidates())).toBeNull();
  expect(f.objects.head).not.toHaveBeenCalled();
});

it('ranks selected batches across canvases, then active material and granted inputs by source age', async () => {
  const f = await fixture();
  const second = randomUUID();
  const a = await f.asset();
  const b = await f.asset();
  const c = await f.asset();
  const old = await f.asset();
  const grant = await f.asset(f.otherId);
  const material = await f.asset();
  await f.pool.query(
    "INSERT INTO mio_canvases(id,owner_id,project_id,title,document) VALUES($1,$2,$3,'second','{}')",
    [second, f.ownerId, f.project],
  );
  await f.pool.query(
    `INSERT INTO mio_canvas_nodes(owner_id,canvas_id,node_id,node_type)
      VALUES($1,$2,'node','image'),($1,$3,'node','image')`,
    [f.ownerId, f.first, second],
  );
  async function batch(canvas: string, ids: string[], selected: boolean) {
    const batchId = randomUUID();
    await f.pool.query(
      "INSERT INTO mio_canvas_result_batches(id,owner_id,canvas_id,node_id) VALUES($1,$2,$3,'node')",
      [batchId, f.ownerId, canvas],
    );
    const { rows } = await f.pool.query<{ id: string }>(
      `INSERT INTO mio_canvas_results(id,owner_id,canvas_id,node_id,batch_id,output_index,asset_id)
       SELECT gen_random_uuid(),$1,$2,'node',$3,ordinal-1,asset FROM unnest($4::uuid[])
       WITH ORDINALITY AS u(asset,ordinal) RETURNING id`,
      [f.ownerId, canvas, batchId, ids],
    );
    if (selected)
      await f.pool.query('UPDATE mio_canvas_nodes SET current_result_id=$1 WHERE canvas_id=$2', [
        rows.at(-1)!.id,
        canvas,
      ]);
  }
  await batch(f.first, [a], true);
  await batch(second, [b, c], true);
  await batch(f.first, [old], false);
  await f.pool.query(
    'INSERT INTO mio_canvas_granted_assets(owner_id,canvas_id,asset_id,source_owner_id) VALUES($1,$2,$3,$4)',
    [f.ownerId, f.first, grant, f.otherId],
  );
  const materialId = randomUUID();
  await f.pool.query(
    `WITH groups AS (
      INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,upstream_scope,group_type,name,auth_status,state)
      VALUES(gen_random_uuid(),$1,'onelink',gen_random_uuid(),'onelink-volc-ark','aigc','demo','not_applicable','ready') RETURNING id
    )
    INSERT INTO mio_materials(id,owner_id,provider_type,group_id,source_asset_id,asset_type,name,state,registration_credential_version)
    SELECT $2,$1,'onelink',id,$3,'image','demo','active',1 FROM groups`,
    [f.ownerId, materialId, material],
  );
  await f.pool.query("UPDATE mio_assets SET created_at=now()-interval '1 hour' WHERE id=$1", [
    grant,
  ]);
  await f.pool.query(
    `INSERT INTO mio_canvas_inputs(owner_id,canvas_id,node_id,position_id,position_order,granted_asset_id,material_id)
     VALUES($1,$2,'node','g',0,$3,NULL),($1,$2,'node','m',1,NULL,$4)`,
    [f.ownerId, f.first, grant, materialId],
  );
  expect(await f.candidates()).toEqual([b, c, a, material, grant]);
  await f.pool.query("UPDATE mio_materials SET state='deleted' WHERE id=$1", [materialId]);
  expect(await f.candidates()).toEqual([b, c, a, grant]);
  expect(
    await f.transaction((client) => canvasCoverCandidates(client, f.otherId, f.project)),
  ).toEqual([]);
});

it('copies the live WebP thumbnail first and decodes at 480px only when missing or reclaimed', async () => {
  const f = await fixture();
  const image = await f.image(
    await sharp({ create: { width: 1200, height: 600, channels: 3, background: '#48a' } })
      .png()
      .toBuffer(),
  );
  const key = 'mio/thumbnails/' + image + '.webp';
  const thumbnail = await sharp({
    create: { width: 480, height: 240, channels: 3, background: '#48a' },
  })
    .webp()
    .toBuffer();
  f.contents.set(key, thumbnail);
  await f.pool.query(
    `INSERT INTO mio_asset_thumbnails(asset_id,owner_id,thumbnail_key,content_type,size_bytes,width,height)
     VALUES($1,$2,$3,'image/webp',$4,480,240)`,
    [image, f.ownerId, key, thumbnail.length],
  );
  expect(await prepareCover(f.pool, f.objects, [image])).toEqual({
    key,
    contentType: 'image/webp',
    size: thumbnail.length,
    etag: sha256Bytes(thumbnail),
  });
  expect(f.objects.readImage).not.toHaveBeenCalled();
  f.contents.delete(key);
  const broken = await f.image(Buffer.from('not an image'));
  const generated = await prepareCover(f.pool, f.objects, [broken, image]);
  if (!generated || !('bytes' in generated)) throw new Error('missing converted cover');
  expect(await sharp(generated.bytes).metadata()).toMatchObject({
    format: 'webp',
    width: 480,
    height: 240,
  });
  f.contents.set(key, thumbnail);
  await f.pool.query(
    "INSERT INTO mio_asset_gc_objects(object_key,owner_id,state) VALUES($1,$2,'pending')",
    [key, f.ownerId],
  );
  expect(await prepareCover(f.pool, f.objects, [image])).toEqual(generated);
  f.objects.head.mockRejectedValueOnce(new Error('STORAGE_OFFLINE'));
  await expect(prepareCover(f.pool, f.objects, [image])).rejects.toThrow('STORAGE_OFFLINE');
});

it('uses canvas, companion and intent stills in order and excludes previews and mislabeled video', async () => {
  const f = await fixture(true);
  const source = await f.asset(f.otherId, 'video/mp4');
  async function job(profile: 'canvas' | 'ordinary' | 'trim') {
    const id = randomUUID();
    const request = randomUUID();
    await f.pool.query(
      `INSERT INTO mio_media_jobs(id,owner_id,request_id,request_hash,operation,parameters,inputs,
         profile,state,attempt,attempt_id,command_id)
       VALUES($1,$2,$3,'demo',$4,$5,$6,'standard-media','succeeded',1,gen_random_uuid(),gen_random_uuid())`,
      [
        id,
        f.otherId,
        request,
        profile === 'trim' ? 'video.trim' : 'video.derivatives',
        JSON.stringify({ profile }),
        JSON.stringify([{ assetId: source }]),
      ],
    );
    if (profile === 'canvas')
      await f.pool.query(
        'INSERT INTO mio_canvas_derivatives(owner_id,asset_id,request_id,job_id) VALUES($1,$2,$3,$4)',
        [f.otherId, source, request, id],
      );
    if (profile === 'ordinary')
      await f.pool.query(
        "INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile,request_id,job_id) VALUES($1,$2,'ordinary',$3,$4)",
        [source, f.otherId, request, id],
      );
    return id;
  }
  async function file(jobId: string, role: string, mime: string, asset?: string) {
    const id = asset ?? (await f.asset(f.otherId, mime));
    const data = Buffer.alloc(42, 42);
    const { rows } = await f.pool.query<{ object_key: string }>(
      `INSERT INTO mio_media_files(asset_id,job_id,name,role,object_key,size_bytes,etag,sha256,content_type)
       SELECT id,$2,$3,$4,raw_key,size_bytes,$5,$5,content_type FROM mio_assets WHERE id=$1 RETURNING object_key`,
      [id, jobId, id, role, sha256Bytes(data)],
    );
    const key = rows[0]!.object_key;
    f.contents.set(key, data);
    return key;
  }
  const canvas = await job('canvas');
  const primary = await job('trim');
  const ordinary = await job('ordinary');
  await file(primary, 'primary', 'video/mp4', source);
  const companion = await file(primary, 'poster', 'image/jpeg');
  const fallback = await file(ordinary, 'poster', 'image/webp');
  const preview = await file(canvas, 'preview', 'video/mp4');
  await file(canvas, 'poster', 'video/mp4');
  const thumbnail = await file(canvas, 'thumbnail', 'image/jpeg');
  expect((await videoDerivatives(f.pool, [source])).map((d) => d.key)).toEqual([
    thumbnail,
    preview,
    companion,
    fallback,
  ]);
  const prepare = () => prepareCover(f.pool, f.objects, [source]);
  expect(await prepare()).toMatchObject({ key: thumbnail, contentType: 'image/jpeg' });
  f.contents.delete(thumbnail);
  expect(await prepare()).toMatchObject({ key: companion });
  await f.pool.query("UPDATE mio_media_jobs SET state='failed' WHERE id=$1", [primary]);
  expect(await prepare()).toMatchObject({ key: fallback });
  await f.pool.query(
    "INSERT INTO mio_asset_gc_objects(owner_id,object_key,state) VALUES($1,$2,'deleting')",
    [f.otherId, fallback],
  );
  expect(await prepare()).toBeNull();
  expect(f.objects.head.mock.calls.flat()).not.toContain(preview);
});

it('preserves a frozen poster even when the media job tables are absent', async () => {
  const f = await fixture();
  const video = await f.asset(f.otherId, 'video/mp4');
  const poster = await f.asset(f.otherId);
  const data = Buffer.alloc(42, 64);
  const { rows } = await f.pool.query<{ raw_key: string }>(
    'UPDATE mio_assets SET source_etag=$2 WHERE id=$1 RETURNING raw_key',
    [poster, sha256Bytes(data)],
  );
  const key = rows[0]!.raw_key;
  f.contents.set(key, data);
  await f.pool.query(
    "INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id) VALUES($1,$2,'canvas_video_poster',$3)",
    [f.otherId, poster, video],
  );
  expect(await prepareCover(f.pool, f.objects, [video])).toMatchObject({
    key,
    contentType: 'image/png',
  });
});

function posterAdmission(store: MediaStore): CoverMedia['create'] {
  return async (actor, request) => {
    const video = request.inputs[0].assetId;
    const [asset] = await store.inputs(actor.userId, [video]);
    const { job } = await store.create(actor.userId, request, [
      { assetId: video, key: asset!.raw_key, sizeBytes: 42, etag: 'original' },
    ]);
    return { job: { jobId: job.id, status: job.state } };
  };
}

it('admits one poster job as the actual source owner and waits for the persisted media file', async () => {
  const f = await fixture(true);
  const video = await f.asset(f.otherId, 'video/mp4');
  const store = new MediaStore(f.pool);
  const admit = posterAdmission(store);
  const calls: string[] = [];
  const media: CoverMedia = {
    async create(actor, request) {
      calls.push(request.operation);
      expect(actor.userId).toBe(f.otherId);
      expect(request).toMatchObject({
        operation: 'video.derivatives',
        inputs: [{ assetId: video }],
        parameters: { profile: 'poster' },
      });
      return admit(actor, request);
    },
    async get(actor, id) {
      calls.push('get');
      const job = (await store.ownerView(id, actor.userId))!;
      const prefix = mediaObjectPrefix(id, job.attempt_id);
      const put = (name: string, bytes: Buffer) => {
        const key = prefix + name;
        f.contents.set(key, bytes);
        const sha256 = sha256Bytes(bytes);
        return { key, etag: sha256, sha256, sizeBytes: bytes.length };
      };
      const data = await sharp({
        create: { width: 16, height: 9, channels: 3, background: '#48a' },
      })
        .jpeg()
        .toBuffer();
      const manifest = {
        version: 1 as const,
        jobId: id,
        attemptId: job.attempt_id,
        profile: job.profile,
        operation: job.operation,
        data: {},
        files: [
          {
            name: 'poster.jpg',
            role: 'poster' as const,
            contentType: 'image/jpeg',
            ...put('poster.jpg', data),
          },
        ],
      };
      await store.accept(
        {
          version: 1,
          type: 'media.result',
          messageId: randomUUID(),
          jobId: id,
          attempt: job.attempt,
          attemptId: job.attempt_id,
          commandId: job.command_id,
          state: 'succeeded',
          manifest: put('manifest.json', Buffer.from(JSON.stringify(manifest))),
        },
        manifest,
      );
      return { jobId: id, status: (await store.ownerView(id, actor.userId))!.state };
    },
  };
  const ready = await prepareCover(f.pool, f.objects, [video], media);
  expect(ready).toMatchObject({
    key: expect.stringContaining('poster.jpg'),
    contentType: 'image/jpeg',
  });
  expect(await prepareCover(f.pool, f.objects, [video], media)).toEqual(ready);
  expect(calls).toEqual(['video.derivatives', 'get']);
});

it('skips poster admission for a closed grantor and uses the next canvas image', async () => {
  const f = await fixture(true);
  const image = await f.image(
    await sharp({ create: { width: 8, height: 8, channels: 3, background: '#48a' } })
      .png()
      .toBuffer(),
  );
  const video = await f.asset(f.otherId, 'video/mp4');
  await f.pool.query(
    `INSERT INTO mio_canvas_nodes(owner_id,canvas_id,node_id,node_type)
     VALUES($1,$2,'v','video'),($1,$2,'i','image')`,
    [f.ownerId, f.first],
  );
  await f.pool.query(
    'INSERT INTO mio_canvas_granted_assets(owner_id,canvas_id,asset_id,source_owner_id) VALUES($1,$2,$3,$4)',
    [f.ownerId, f.first, video, f.otherId],
  );
  await f.pool.query(
    `INSERT INTO mio_canvas_inputs(owner_id,canvas_id,node_id,position_id,position_order,granted_asset_id,asset_id)
     VALUES($1,$2,'v','v',0,$3,NULL),($1,$2,'i','i',0,NULL,$4)`,
    [f.ownerId, f.first, video, image],
  );
  await f.pool.query('INSERT INTO mio_closed_accounts(user_id,finalized_at) VALUES($1,now())', [
    f.otherId,
  ]);
  const ids = await f.candidates();
  expect(ids).toEqual([video, image]);
  const create = vi.fn(posterAdmission(new MediaStore(f.pool)));
  const media: CoverMedia = {
    create,
    async get() {
      throw new Error('unexpected poll');
    },
  };
  expect(await prepareCover(f.pool, f.objects, ids, media)).toMatchObject({
    bytes: expect.any(Uint8Array),
  });
  expect(await prepareCover(f.pool, f.objects, [video], media)).toBeNull();
  expect(create).not.toHaveBeenCalled();
});

it('bounds a stalled compute admission at 15 seconds, then continues with the next static candidate', async () => {
  const f = await fixture(true);
  const videos = [await f.asset(f.ownerId, 'video/mp4'), await f.asset(f.ownerId, 'video/mp4')];
  const image = await f.image(
    await sharp({ create: { width: 8, height: 8, channels: 3, background: '#48a' } })
      .png()
      .toBuffer(),
  );
  const timeout = new AbortController();
  const abort = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal);
  const create = vi.fn(async () => {
    timeout.abort();
    return new Promise<never>(() => {});
  });
  try {
    const cover = await prepareCover(f.pool, f.objects, [...videos, image], {
      create,
      get: async () => {
        throw new Error('unexpected poll');
      },
    });
    expect(cover).toMatchObject({ bytes: expect.any(Uint8Array) });
    expect(create).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0]).toEqual([15_000]);
  } finally {
    abort.mockRestore();
  }
});

it('joins a pending automatic request, but does not reuse a failed poster job for a new publish', async () => {
  const f = await fixture(true);
  const id = await f.asset(f.ownerId, 'video/mp4');
  const request = randomUUID();
  const job = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile,request_id,job_id)
      VALUES($1,$2,'poster',$3,$4)`,
    [id, f.ownerId, request, job],
  );
  await f.pool.query(
    `INSERT INTO mio_media_jobs(id,owner_id,request_id,request_hash,operation,parameters,inputs,
      profile,state,attempt,attempt_id,command_id)
      VALUES($1,$2,$3,'demo','video.derivatives','{"profile":"poster"}',$4,'standard-media','queued',1,
        gen_random_uuid(),gen_random_uuid())`,
    [job, f.ownerId, request, JSON.stringify([{ assetId: id }])],
  );
  const requests: string[] = [];
  const media: CoverMedia = {
    async create(_, input) {
      requests.push(input.requestId);
      return { job: { jobId: job, status: 'failed' } };
    },
    async get() {
      throw new Error('unexpected poll');
    },
  };
  expect(await prepareCover(f.pool, f.objects, [id], media)).toBeNull();
  expect(requests).toEqual([request]);
  await f.pool.query("UPDATE mio_media_jobs SET state='failed' WHERE id=$1", [job]);
  expect(await prepareCover(f.pool, f.objects, [id], media)).toBeNull();
  expect(requests).toHaveLength(2);
  expect(requests[1]).not.toBe(request);
});
