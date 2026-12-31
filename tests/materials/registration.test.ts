import { randomUUID, createHash } from 'node:crypto';
import sharp from 'sharp';
import { createServer } from 'node:http';
import { createMaterialHandler } from '../../src/materials/http.ts';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createAssetStore } from '../../src/assets/store.ts';
import { createAssetService } from '../../src/assets/service.ts';
import { MAX_MATERIAL_VIDEO_SOURCE_BYTES } from '../../src/assets/contracts.ts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { materialFixture, envelope } from './fixture.ts';
import { createMaterialService } from '../../src/materials/service.ts';
import { createMaterialStore } from '../../src/materials/store.ts';
import { createMaterialUpstream } from '../../src/integrations/onelink/materials.ts';

const png = () =>
  sharp({ create: { width: 300, height: 300, channels: 3, background: 'red' } })
    .png()
    .toBuffer();
async function fixture() {
  const f = await materialFixture();
  const bytes = new Map<string, Buffer>();
  const objectSizes = new Map<string, number>();
  let gate: (() => Promise<void>) | undefined;
  const read = vi.fn(async (key: string, etag: string, size: number, signal: AbortSignal) => {
    signal.throwIfAborted();
    await gate?.();
    const data = bytes.get(key)!;
    if (etag !== createHash('sha256').update(data).digest('hex')) throw { statusCode: 412 };
    if (data.length !== size) throw new Error('SIZE');
    return data;
  });
  const head = vi.fn(async (key: string) => {
    const data = bytes.get(key);
    if (!data) throw { statusCode: 404 };
    return {
      size: objectSizes.get(key) ?? data.length,
      etag: createHash('sha256').update(data).digest('hex'),
    };
  });
  const readPrefix = vi.fn(
    async (key: string, etag: string, size: number, max: number, signal: AbortSignal) => {
      signal.throwIfAborted();
      const data = bytes.get(key)!;
      if (etag !== createHash('sha256').update(data).digest('hex')) throw { statusCode: 412 };
      expect(size).toBe(objectSizes.get(key) ?? data.length);
      return data.subarray(0, Math.min(size - 1, max));
    },
  );
  const objects: AssetObjectStore = {
    uploadUrl: () => '',
    downloadUrl: () => '',
    materialUrl: (key) => `https://cos.example/${key}?sign=private`,
    head,
    readPrefix,
    readImage: read,
    copy: async () => {},
    delete: vi.fn(async () => {}),
  };
  const assets = createAssetService(await createAssetStore(f.database.url), objects);
  const source = vi.spyOn(assets, 'readMaterialSource');
  const service = createMaterialService(
    await createMaterialStore(f.database.url),
    f.provider,
    createMaterialUpstream(f.transport),
    assets,
  );
  onTestFinished(async () => {
    await service.close();
    await assets.close();
    await f.close();
  });
  const asset = async (
    data: Buffer | undefined = undefined,
    owner: string = f.actor.userId,
    state = 'ready',
    contentType = 'image/png',
    objectSize?: number,
  ) => {
    data ??= await png();
    const id = randomUUID(),
      key = `mio/raw/${id}/${randomUUID()}`;
    bytes.set(key, data);
    if (objectSize !== undefined) objectSizes.set(key, objectSize);
    await f.pool.query(
      "INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at) VALUES($1,$2,'image.png',$3,$4,$5,$6,$7,'staging-etag',now()+interval '1 day')",
      [id, owner, contentType, objectSize ?? data.length, `mio/staging/${id}`, key, state],
    );
    return { id, key, data };
  };
  return {
    ...f,
    assets,
    service,
    source,
    asset,
    read,
    readPrefix,
    head,
    objects,
    bytes,
    gate(value: typeof gate) {
      gate = value;
    },
  };
}

it('registers one owned ready immutable original, persists summaries but no signed URL, then normalizes actual review states', async () => {
  const f = await fixture(),
    group = await f.create(),
    asset = await f.asset();
  const request = randomUUID();
  const result = await f.service.register(f.actor, group.groupId, request, asset.id, 'Portrait');
  expect(result).toMatchObject({
    operation: { state: 'succeeded' },
    material: { state: 'processing', sourceAssetId: asset.id, pollAfterMs: 4000 },
  });
  const id = result.material!.materialId;
  const row = await f.store.ownedMaterial(f.actor.userId, id);
  expect(row.raw_snapshot).toMatchObject({
    version: 1,
    rawKey: asset.key,
    sha256: createHash('sha256').update(asset.data).digest('hex'),
    width: 300,
    height: 300,
    pages: 1,
    totalPixels: 90_000,
  });
  expect(JSON.stringify(row.raw_snapshot)).not.toContain('private');
  expect(
    (await f.pool.query('SELECT raw_key,state,source_etag FROM mio_assets WHERE id=$1', [asset.id]))
      .rows[0],
  ).toEqual({ raw_key: asset.key, state: 'ready', source_etag: 'staging-etag' });
  const call = f.transport.mock.calls.find(([url]) => String(url).includes('Action=CreateAsset&'))!;
  expect(JSON.parse(String(call[1]?.body))).toMatchObject({
    GroupId: group.upstreamId,
    URL: `https://cos.example/${asset.key}?sign=private`,
    AssetType: 'Image',
    Name: 'Portrait',
  });
  expect(
    (await f.service.register(f.actor, group.groupId, request, asset.id, 'Portrait')).operation
      .operationId,
  ).toBe(result.operation.operationId);
  await expect(
    f.service.register(f.actor, group.groupId, request, asset.id, 'Different'),
  ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  for (const [status, state, errorCode] of [
    ['Active', 'active', null],
    ['Failed', 'failed', 'UPSTREAM_MATERIAL_FAILED'],
    ['Rejected', 'rejected', null],
    ['unexpected', 'unknown', null],
  ] as const) {
    const upstreamAssetId = await f.upstreamAsset(id);
    if (!upstreamAssetId) throw new Error('fixture asset binding missing');
    f.items.get(upstreamAssetId)!.Status = status;
    await f.pool.query(
      'UPDATE mio_material_asset_bindings SET next_query_at=NULL WHERE material_id=$1',
      [id],
    );
    expect(await f.service.refresh(f.actor, id)).toMatchObject({ state, errorCode });
  }
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=CreateAsset&')),
  ).toHaveLength(1);
  expect(f.objects.delete).not.toHaveBeenCalled();
});

function videoPrefix(format: 'mp4' | 'mov'): Buffer {
  const bytes = Buffer.alloc(1024);
  const brand = format === 'mp4' ? 'isom' : 'qt  ';
  bytes.writeUInt32BE(20);
  bytes.write('ftyp', 4);
  bytes.write(brand, 8);
  bytes.write(brand, 16);
  return bytes;
}

it.each([
  ['mp4', 'video/mp4'],
  ['mov', 'video/quicktime'],
] as const)(
  'registers %s via its 1 KiB prefix and preserves video type in GetAsset and ListAssets',
  async (format, mime) => {
    const f = await fixture();
    const group = await f.create();
    const asset = await f.asset(
      videoPrefix(format),
      f.actor.userId,
      'ready',
      mime,
      MAX_MATERIAL_VIDEO_SOURCE_BYTES,
    );
    const result = await f.service.register(f.actor, group.groupId, randomUUID(), asset.id, format);
    expect(result).toMatchObject({
      operation: { state: 'succeeded' },
      material: { state: 'processing', assetType: 'video', sourceAssetId: asset.id },
    });
    const id = result.material!.materialId;
    const row = await f.store.ownedMaterial(f.actor.userId, id);
    const etag = createHash('sha256').update(asset.data).digest('hex');
    expect(f.head.mock.calls).toEqual([[asset.key], [asset.key]]);
    expect(f.readPrefix.mock.calls).toEqual([
      [asset.key, etag, MAX_MATERIAL_VIDEO_SOURCE_BYTES, 1024, expect.any(AbortSignal)],
    ]);
    expect(f.read).not.toHaveBeenCalled();
    expect(row.raw_snapshot).toEqual({
      version: 1,
      rawKey: asset.key,
      rawEtag: etag,
      size: MAX_MATERIAL_VIDEO_SOURCE_BYTES,
      contentType: mime,
    });
    const call = f.transport.mock.calls.find(
      ([url]) => new URL(String(url)).searchParams.get('Action') === 'CreateAsset',
    )!;
    expect(JSON.parse(String(call[1]?.body))).toEqual({
      GroupId: group.upstreamId,
      URL: `https://cos.example/${asset.key}?sign=private`,
      AssetType: 'Video',
      Name: format,
    });
    const upstreamAssetId = await f.upstreamAsset(id);
    if (!upstreamAssetId) throw new Error('fixture asset binding missing');
    f.items.get(upstreamAssetId)!.Status = 'Active';
    await f.pool.query(
      'UPDATE mio_material_asset_bindings SET next_query_at=NULL WHERE material_id=$1',
      [id],
    );
    await expect(f.service.refresh(f.actor, id)).resolves.toMatchObject({
      materialId: id,
      assetType: 'video',
      state: 'active',
    });
    await f.pool.query("UPDATE mio_materials SET asset_type='image' WHERE id=$1", [id]);
    f.add(group.upstreamId, 900, 'Active', 'Video');
    f.add(group.upstreamId, 901);
    await expect(f.service.sync(f.actor, group.groupId)).resolves.toMatchObject({ syncedCount: 3 });
    expect((await f.service.materials(f.actor, group.groupId, 10)).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ materialId: id, assetType: 'video' }),
        expect.objectContaining({ name: 'Item 900', assetType: 'video', sourceAssetId: null }),
        expect.objectContaining({ name: 'Item 901', assetType: 'image' }),
      ]),
    );
    expect(f.objects.delete).not.toHaveBeenCalled();
  },
);

it('settles a synchronous video rejection once and keeps the source asset and COS object', async () => {
  const f = await fixture();
  const group = await f.create();
  const asset = await f.asset(videoPrefix('mp4'), f.actor.userId, 'ready', 'video/mp4');
  f.override(async (action) =>
    action === 'CreateAsset'
      ? envelope(action, {}, 400, 'InvalidParameter.DurationTooShort', '视频时长不足')
      : undefined,
  );
  const requestId = randomUUID();
  const result = await f.service.register(f.actor, group.groupId, requestId, asset.id);
  expect(result).toMatchObject({
    operation: { state: 'failed', errorCode: 'UPSTREAM_REJECTED', errorMessage: '视频时长不足' },
  });
  expect(await f.service.materials(f.actor, group.groupId, 10)).toMatchObject({
    items: [{ state: 'failed', errorMessage: '视频时长不足' }],
  });
  await expect(f.service.register(f.actor, group.groupId, requestId, asset.id)).resolves.toEqual(
    result,
  );
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=CreateAsset&')),
  ).toHaveLength(1);
  expect(
    (
      await f.pool.query(
        'SELECT m.state,m.asset_type,m.error_code,a.state AS source_state,a.raw_key FROM mio_materials m JOIN mio_assets a ON a.id=m.source_asset_id WHERE m.source_asset_id=$1',
        [asset.id],
      )
    ).rows,
  ).toEqual([
    {
      state: 'failed',
      asset_type: 'video',
      error_code: 'UPSTREAM_REJECTED',
      source_state: 'ready',
      raw_key: asset.key,
    },
  ]);
  expect(f.objects.delete).not.toHaveBeenCalled();
  expect(f.bytes.get(asset.key)).toEqual(asset.data);
});

it('fails video registration on a conditional read conflict or mismatched HEAD length before upstream lookup', async () => {
  const f = await fixture();
  const group = await f.create();
  const asset = await f.asset(videoPrefix('mp4'), f.actor.userId, 'ready', 'video/mp4');
  f.readPrefix.mockRejectedValueOnce({ statusCode: 412 });
  const calls = f.transport.mock.calls.length;
  await expect(
    f.service.register(f.actor, group.groupId, randomUUID(), asset.id),
  ).rejects.toMatchObject({
    status: 409,
    code: 'ASSET_SOURCE_CHANGED',
  });
  f.head.mockResolvedValueOnce({ size: asset.data.length + 1, etag: 'raw-etag' });
  await expect(
    f.service.register(f.actor, group.groupId, randomUUID(), asset.id),
  ).rejects.toMatchObject({
    status: 409,
    code: 'ASSET_SIZE_MISMATCH',
  });
  expect(f.readPrefix).toHaveBeenCalledTimes(1);
  expect(f.read).not.toHaveBeenCalled();
  expect(f.transport).toHaveBeenCalledTimes(calls);
});

it('bounds full image reads without queueing and admits video while all image slots are occupied', async () => {
  const f = await fixture(),
    group = await f.create(),
    image = await f.asset();
  const video = await f.asset(videoPrefix('mp4'), f.actor.userId, 'ready', 'video/mp4');
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  f.gate(async () => {
    if (f.read.mock.calls.length === 3) entered.resolve();
    await release.promise;
  });
  const register = (id: string) => f.service.register(f.actor, group.groupId, randomUUID(), id);
  const images = Promise.all([register(image.id), register(image.id), register(image.id)]);
  try {
    await entered.promise;
    await expect(register(image.id)).rejects.toMatchObject({ status: 409, code: 'MATERIAL_BUSY' });
    expect(f.head).toHaveBeenCalledTimes(3);
    expect(f.read).toHaveBeenCalledTimes(3);
    expect(await register(video.id)).toMatchObject({ material: { assetType: 'video' } });
    expect(f.readPrefix).toHaveBeenCalledTimes(1);
    await expect(register(image.id)).rejects.toMatchObject({ code: 'MATERIAL_BUSY' });
  } finally {
    release.resolve();
  }
  expect((await images).map((r) => r.operation.state)).toEqual([
    'succeeded',
    'succeeded',
    'succeeded',
  ]);
  expect(f.read).toHaveBeenCalledTimes(3);
});

it('holds image slots until failed native decodes settle and releases every slot', async () => {
  const f = await fixture(),
    group = await f.create(),
    asset = await f.asset();
  const entered = Promise.withResolvers<void>(),
    native = Promise.withResolvers<Buffer>();
  let decoding = 0;
  const raw = vi.spyOn(sharp.prototype, 'raw').mockImplementation(function () {
    this.toBuffer = (async () => {
      if (++decoding === 3) entered.resolve();
      return native.promise;
    }) as typeof this.toBuffer;
    return this;
  });
  const register = () => f.service.register(f.actor, group.groupId, randomUUID(), asset.id);
  const failures = Promise.all(
    [register(), register(), register()].map((action) =>
      expect(action).rejects.toMatchObject({ code: 'MATERIAL_IMAGE_INVALID' }),
    ),
  );
  try {
    await entered.promise;
    await expect(register()).rejects.toMatchObject({ code: 'MATERIAL_BUSY' });
  } finally {
    native.reject(new Error('fixture native timeout'));
    await failures;
    raw.mockRestore();
  }
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=CreateAsset&')),
  ).toHaveLength(0);
  const results = await Promise.all([register(), register(), register()]);
  expect(results.every((r) => r.operation.state === 'succeeded')).toBe(true);
});

it.each(['other-asset', 'not-ready', 'other-group', 'corrupt', 'mime-mismatch', 'too-large'])(
  'rejects invalid registration before remote mutation and preserves source: %s',
  async (kind) => {
    const f = await fixture(),
      group = await f.create();
    const data = kind === 'corrupt' ? Buffer.from('not an image') : await png();
    const asset = await f.asset(
      data,
      kind === 'other-asset' ? 'other' : f.actor.userId,
      kind === 'not-ready' ? 'pending' : 'ready',
      kind === 'mime-mismatch' ? 'image/jpeg' : 'image/png',
    );
    if (kind === 'too-large')
      await f.pool.query('UPDATE mio_assets SET size_bytes=$2 WHERE id=$1', [
        asset.id,
        20 * 1024 * 1024 + 1,
      ]);
    const before = f.transport.mock.calls.length;
    await expect(
      f.service.register(
        kind === 'other-group' ? { userId: 'other', sessionId: 'other' } : f.actor,
        group.groupId,
        randomUUID(),
        asset.id,
      ),
    ).rejects.toBeDefined();
    expect(f.transport).toHaveBeenCalledTimes(before);
    expect(f.bytes.get(asset.key)).toBe(data);
    expect(f.objects.delete).not.toHaveBeenCalled();
  },
);

it('does not squeeze material input through the vision 10MiB budget and accepts the exact material 20MiB bound', async () => {
  const f = await fixture(),
    group = await f.create();
  const data = Buffer.alloc(20 * 1024 * 1024);
  (await png()).copy(data);
  const asset = await f.asset(data);
  await expect(
    f.assets.readVisionSource(f.actor.userId, asset.id, undefined, new AbortController().signal),
  ).rejects.toMatchObject({ code: 'ASSET_INPUT_INVALID' });
  expect(
    (await f.service.register(f.actor, group.groupId, randomUUID(), asset.id)).operation.state,
  ).toBe('succeeded');
});

it('keeps raw identity checks in the same registration-intent transaction after validation', async () => {
  const f = await fixture(),
    group = await f.create(),
    asset = await f.asset();
  f.gate(async () => {
    await f.pool.query("UPDATE mio_assets SET state='expired' WHERE id=$1", [asset.id]);
  });
  await expect(
    f.service.register(f.actor, group.groupId, randomUUID(), asset.id),
  ).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=CreateAsset&')),
  ).toHaveLength(0);
});

it('recovers known registration identity across restart with exact GetAsset and preserves unknown no-ID without reposting', async () => {
  const f = await fixture(),
    group = await f.create(),
    asset = await f.asset();
  // Trigger a real commit failure on the first remote mapping update; the fallback still persists.
  await f.pool.query(
    "CREATE FUNCTION reject_material_mapping() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.upstream_asset_id IS NOT NULL THEN RAISE EXCEPTION 'fixture mapping failure'; END IF; RETURN NEW; END $$",
  );
  await f.pool.query(
    'CREATE TRIGGER reject_material BEFORE INSERT OR UPDATE ON mio_material_asset_bindings FOR EACH ROW EXECUTE FUNCTION reject_material_mapping()',
  );
  const known = await f.service.register(f.actor, group.groupId, randomUUID(), asset.id);
  expect(known.operation.state).toBe('unknown');
  const original = await f.store.operation(f.actor.userId, known.operation.operationId);
  expect(original.protocol_snapshot).toMatchObject({
    upstreamId: expect.stringMatching(/^asset-/),
    upstreamGroupId: group.upstreamId,
  });
  f.items.get(original.protocol_snapshot.upstreamId!)!.Status = 'Failed';
  await f.pool.query('DROP TRIGGER reject_material ON mio_material_asset_bindings');
  const restarted = createMaterialService(
    await createMaterialStore(f.database.url),
    f.provider,
    createMaterialUpstream(f.transport),
    f.assets,
  );
  try {
    const recovered = await restarted.operation(f.actor, known.operation.operationId);
    expect(recovered).toMatchObject({
      state: 'succeeded',
      resultLocalId: original.target_material_id,
    });
    expect(await restarted.material(f.actor, recovered.resultLocalId!)).toMatchObject({
      state: 'failed',
      errorCode: 'UPSTREAM_MATERIAL_FAILED',
    });
  } finally {
    await restarted.close();
  }
  f.override(async (action) => {
    if (action === 'CreateAsset') throw new Error('LOST_ID');
    return;
  });
  const unknown = await f.service.register(f.actor, group.groupId, randomUUID(), asset.id);
  expect(unknown.operation.state).toBe('unknown');
  const calls = f.transport.mock.calls.length;
  expect(await f.service.operation(f.actor, unknown.operation.operationId)).toHaveProperty(
    'state',
    'unknown',
  );
  expect(f.transport).toHaveBeenCalledTimes(calls);
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=CreateAsset&')),
  ).toHaveLength(2);
});

it.each([403, 404])(
  'does not publish a recovered registration when exact GetAsset returns %s',
  async (status) => {
    const f = await fixture(),
      group = await f.create(),
      asset = await f.asset();
    f.override(async (action) => {
      if (action === 'CreateAsset') throw new Error('RESPONSE_LOST');
      return;
    });
    const result = await f.service.register(f.actor, group.groupId, randomUUID(), asset.id);
    const op = await f.store.operation(f.actor.userId, result.operation.operationId);
    // Persist an actually known response identity to exercise the existing recovery claim independently.
    await f.pool.query(
      'UPDATE mio_material_operations SET protocol_snapshot=protocol_snapshot||$2::jsonb WHERE id=$1',
      [op.id, { upstreamId: 'asset-20261120000000-abcde' }],
    );
    f.override(async (action) =>
      action === 'GetAsset'
        ? envelope(action, {}, status, status === 404 ? 'ResourceNotFound' : 'Forbidden')
        : undefined,
    );
    expect(await f.service.operation(f.actor, op.id)).toMatchObject({
      state: 'unknown',
      errorCode: status === 403 ? 'PROVIDER_RESOURCE_FORBIDDEN' : 'UPSTREAM_RESOURCE_NOT_FOUND',
    });
    expect(
      (await f.pool.query('SELECT state FROM mio_materials WHERE id=$1', [op.target_material_id]))
        .rows[0],
    ).toEqual({ state: 'unknown' });
  },
);

it('rejects a global remote material collision without rebinding and allows a source in a different allowed group', async () => {
  const f = await fixture(),
    one = await f.create(),
    two = await f.create(),
    asset = await f.asset();
  const first = await f.service.register(f.actor, one.groupId, randomUUID(), asset.id);
  const material = await f.store.ownedMaterial(f.actor.userId, first.material!.materialId);
  const firstUpstreamAsset = await f.upstreamAsset(material.id);
  if (!firstUpstreamAsset) throw new Error('fixture asset binding missing');
  f.override(async (action) =>
    action === 'CreateAsset' ? envelope(action, { Id: firstUpstreamAsset }) : undefined,
  );
  const collision = await f.service.register(f.actor, two.groupId, randomUUID(), asset.id);
  expect(collision.operation).toMatchObject({
    state: 'unknown',
    errorCode: 'UPSTREAM_RESOURCE_COLLISION',
  });
  expect(
    (
      await f.pool.query(
        `SELECT m.group_id FROM mio_materials m
         JOIN mio_material_asset_bindings b ON b.material_id=m.id
         WHERE b.upstream_asset_id=$1`,
        [firstUpstreamAsset],
      )
    ).rows,
  ).toEqual([{ group_id: one.groupId }]);
  expect(f.bytes.get(asset.key)).toBe(asset.data);
});

it('fails a raw ETag or actual length change without CreateAsset and retains immutable raw storage', async () => {
  const f = await fixture(),
    group = await f.create(),
    asset = await f.asset();
  f.gate(async () => {
    f.bytes.set(asset.key, Buffer.from(asset.data).fill(0));
  });
  await expect(
    f.service.register(f.actor, group.groupId, randomUUID(), asset.id),
  ).rejects.toMatchObject({ code: 'ASSET_SOURCE_CHANGED' });
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=CreateAsset&')),
  ).toHaveLength(0);
  expect(f.objects.delete).not.toHaveBeenCalled();
});

it('registers via the actual Cookie/Origin JSON handler using only local asset identity', async () => {
  const f = await fixture(),
    group = await f.create(),
    asset = await f.asset();
  const origin = 'https://fixture.client';
  const handler = createMaterialHandler(
    f.service,
    async (headers) => (headers.get('cookie') === 'session=owner' ? f.actor : null),
    [origin],
  );
  const server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error();
  const url = `http://127.0.0.1:${address.port}/api/v1/materials/groups/${group.groupId}/materials`;
  const call = (body: unknown, cookie = 'session=owner') =>
    fetch(url, {
      method: 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const input = { requestId: randomUUID(), assetId: asset.id };
  expect((await call(input, '')).status).toBe(401);
  expect((await call({ ...input, url: 'https://untrusted.example' })).status).toBe(400);
  const outboundBefore = f.transport.mock.calls.length;
  for (const [bytes, type, size, code] of [
    [Buffer.from('corrupt'), 'video/mp4', undefined, 'MATERIAL_VIDEO_INVALID'],
    [Buffer.from('x'), 'video/quicktime', undefined, 'MATERIAL_VIDEO_INVALID'],
    [videoPrefix('mov'), 'video/mp4', undefined, 'MATERIAL_VIDEO_INVALID'],
    [videoPrefix('mp4'), 'video/mp4', MAX_MATERIAL_VIDEO_SOURCE_BYTES + 1, 'ASSET_INPUT_INVALID'],
    [videoPrefix('mp4'), 'audio/mp4', undefined, 'ASSET_INPUT_INVALID'],
    [videoPrefix('mp4'), 'video/webm', undefined, 'ASSET_INPUT_INVALID'],
  ] as const) {
    const invalid = await f.asset(bytes, f.actor.userId, 'ready', type, size);
    const denied = await call({ requestId: randomUUID(), assetId: invalid.id });
    expect(denied.status).toBe(400);
    expect(await denied.json()).toMatchObject({ error: { code } });
  }
  expect(f.transport).toHaveBeenCalledTimes(outboundBefore);
  expect(f.read).not.toHaveBeenCalled();
  const response = await call(input);
  expect(response.status, await response.clone().text()).toBe(201);
  expect(await response.json()).toMatchObject({
    material: { sourceAssetId: asset.id, state: 'processing' },
    operation: { state: 'succeeded' },
  });
});

it('freezes the original raw ETag across verification and signing instead of using the staging ETag', async () => {
  const f = await fixture(),
    group = await f.create(),
    asset = await f.asset();
  const create = f.transport.mock.calls.length;
  const readImplementation = f.read.getMockImplementation();
  if (!readImplementation) throw new Error('read fixture implementation missing');
  f.read.mockImplementationOnce(async (...args) => {
    const data = await readImplementation(...args);
    f.bytes.set(asset.key, Buffer.from(asset.data).fill(0));
    return data;
  });
  await expect(
    f.service.register(f.actor, group.groupId, randomUUID(), asset.id),
  ).rejects.toMatchObject({ code: 'ASSET_SOURCE_CHANGED' });
  expect(
    f.transport.mock.calls
      .slice(create)
      .filter(([url]) => String(url).includes('Action=CreateAsset&')),
  ).toHaveLength(0);
});

it.each(['real', 'aigc'])(
  'allows concurrent %s registrations and polls while replaying a pending request only once',
  async (type) => {
    const f = await fixture(),
      group = await f.create(),
      asset = await f.asset();
    if (type === 'real') {
      await f.pool.query(
        "UPDATE mio_material_groups SET group_type='real',auth_status='verified' WHERE id=$1",
        [group.groupId],
      );
    }
    f.add(group.upstreamId, 101, 'Processing');
    f.add(group.upstreamId, 102, 'Processing');
    await f.service.sync(f.actor, group.groupId);
    const [one, two] = await f.store.materials(f.actor.userId, group.groupId, 10);
    const request = randomUUID();
    const creating = Promise.withResolvers<void>(),
      polling = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    f.override(async (action, body) => {
      if (action === 'CreateAsset' && body.Name === 'First') {
        creating.resolve();
        await release.promise;
      }
      if (action === 'GetAsset' && body.Id === (await f.upstreamAsset(one!.id))) {
        polling.resolve();
        await release.promise;
      }
      return;
    });
    const first = f.service.register(f.actor, group.groupId, request, asset.id, 'First');
    const refresh = f.service.refresh(f.actor, one!.id);
    try {
      await Promise.all([creating.promise, polling.promise]);
      expect(await f.store.ownedGroup(f.actor.userId, group.groupId)).toMatchObject({
        sync_lease_id: null,
        sync_lease_until: null,
      });
      const replay = await f.service.register(f.actor, group.groupId, request, asset.id, 'First');
      expect(replay.operation.state).toBe('creating');
      expect(f.source).toHaveBeenCalledTimes(1);
      await expect(f.service.refresh(f.actor, one!.id)).rejects.toMatchObject({
        status: 429,
        code: 'MATERIAL_QUERY_LIMITED',
      });
      expect(await f.service.refresh(f.actor, two!.id)).toMatchObject({ state: 'processing' });
      const other = await f.asset();
      expect(
        await f.service.register(f.actor, group.groupId, randomUUID(), other.id),
      ).toMatchObject({ operation: { state: 'succeeded' } });
      expect(
        f.transport.mock.calls.filter(([url]) => String(url).includes('Action=CreateAsset&')),
      ).toHaveLength(2);
      await expect(f.service.sync(f.actor, group.groupId)).rejects.toMatchObject({
        code: 'MATERIAL_BUSY',
      });
      const pending = await f.store.operation(f.actor.userId, replay.operation.operationId);
      expect(pending.request_id).toBe(request);
    } finally {
      release.resolve();
    }
    expect((await first).operation.state).toBe('succeeded');
    expect((await refresh).state).toBe('processing');
  },
);

it('completes a second owner upload on the same service while the first CreateAsset is pending', async () => {
  const f = await fixture();
  const a = f.actor,
    b = { userId: randomUUID(), sessionId: 'other' };
  await f.provider.save(b, 0, 'synthetic-material-other-key');
  const groupA = (await f.service.createGroup(a, randomUUID(), 'First')).group!;
  const groupB = (await f.service.createGroup(b, randomUUID(), 'Second')).group!;
  await f.pool.query(
    "UPDATE mio_material_groups SET group_type='real',auth_status='verified' WHERE owner_id=$1 AND id=$2",
    [a.userId, groupA.groupId],
  );
  const imageA = await f.asset(undefined, a.userId),
    imageB = await f.asset(undefined, b.userId);
  const remoteA = await f.upstreamGroup(groupA.groupId, a.userId);
  if (!remoteA) throw new Error('fixture group binding missing');
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  f.override(async (action, body) => {
    if (action === 'CreateAsset' && body.GroupId === remoteA) {
      entered.resolve();
      await release.promise;
    }
    return;
  });
  // Even identical request IDs belong to separate owner namespaces.
  const request = randomUUID();
  const first = f.service.register(a, groupA.groupId, request, imageA.id);
  let second;
  try {
    await entered.promise;
    second = await f.service.register(b, groupB.groupId, request, imageB.id);
    expect(second.operation.state).toBe('succeeded');
    expect(await f.store.materials(a.userId, groupA.groupId, 10)).toMatchObject([
      { state: 'registering', source_asset_id: imageA.id },
    ]);
  } finally {
    release.resolve();
  }
  const result = await first;
  expect(result.operation.state).toBe('succeeded');
  expect(result.operation.operationId).not.toBe(second.operation.operationId);
  for (const [owner, other, group, image, saved] of [
    [a, b, groupA, imageA, result],
    [b, a, groupB, imageB, second],
  ] as const) {
    const id = saved.material!.materialId;
    const row = await f.store.ownedMaterial(owner.userId, id);
    expect(row).toMatchObject({
      owner_id: owner.userId,
      group_id: group.groupId,
      source_asset_id: image.id,
      state: 'processing',
    });
    const upstreamAssetId = await f.upstreamAsset(id, owner.userId);
    const upstreamGroupId = await f.upstreamGroup(group.groupId, owner.userId);
    if (!upstreamAssetId || !upstreamGroupId) throw new Error('fixture binding missing');
    expect(f.items.get(upstreamAssetId)!.GroupId).toBe(upstreamGroupId);
    await expect(f.service.material(other, id)).rejects.toMatchObject({
      status: 404,
      code: 'MATERIAL_NOT_FOUND',
    });
    await expect(f.service.operation(other, saved.operation.operationId)).rejects.toMatchObject({
      status: 404,
      code: 'MATERIAL_NOT_FOUND',
    });
  }
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=CreateAsset&')),
  ).toHaveLength(2);
});

it('frees every image slot before waiting for CreateAsset', async () => {
  const f = await fixture(),
    group = await f.create(),
    image = await f.asset();
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let outstanding = 0;
  f.override(async (action, body) => {
    if (action === 'CreateAsset' && body.Name === 'Held') {
      if (++outstanding === 3) entered.resolve();
      await release.promise;
    }
    return;
  });
  const register = (name: string) =>
    f.service.register(f.actor, group.groupId, randomUUID(), image.id, name);
  const held = Promise.all([register('Held'), register('Held'), register('Held')]);
  try {
    await entered.promise;
    expect((await register('Independent')).operation.state).toBe('succeeded');
  } finally {
    release.resolve();
  }
  expect((await held).every((r) => r.operation.state === 'succeeded')).toBe(true);
});

it('checks same-request operation inside the group lock before admission across service instances', async () => {
  const f = await fixture(),
    group = await f.create(),
    asset = await f.asset();
  const request = randomUUID();
  const otherStore = await createMaterialStore(f.database.url);
  const other = createMaterialService(
    otherStore,
    f.provider,
    createMaterialUpstream(f.transport),
    f.assets,
  );
  const enter = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  f.override(async (action) => {
    if (action === 'CreateAsset') {
      enter.resolve();
      await release.promise;
    }
    return;
  });
  try {
    const first = f.service.register(f.actor, group.groupId, request, asset.id);
    await enter.promise;
    const op = (
      await f.pool.query(
        'SELECT * FROM mio_material_operations WHERE owner_id=$1 AND request_id=$2',
        [f.actor.userId, request],
      )
    ).rows[0];
    const material = (
      await f.pool.query('SELECT raw_snapshot FROM mio_materials WHERE id=$1', [
        op.target_material_id,
      ])
    ).rows[0];
    const { operation, fresh } = await otherStore.beginRegister(
      f.actor.userId,
      request,
      op.input_hash,
      await f.store.ownedGroup(f.actor.userId, group.groupId),
      asset.id,
      '',
      { ...material.raw_snapshot, assetType: 'image' },
      await f.provider.snapshotAccount(f.actor.userId),
      '33',
    );
    expect(fresh).toBe(false);
    expect(operation.id).toBe(op.id);
    expect(await other.register(f.actor, group.groupId, request, asset.id)).toMatchObject({
      operation: { operationId: op.id },
    });
    release.resolve();
    expect((await first).operation.state).toBe('succeeded');
    expect(
      f.transport.mock.calls.filter(([url]) => String(url).includes('Action=CreateAsset&')),
    ).toHaveLength(1);
  } finally {
    release.resolve();
    await other.close();
  }
});

it('accepts an existing registered derived image using its local identity without another browser upload', async () => {
  const f = await fixture(),
    group = await f.create(),
    asset = await f.asset();
  const key = `mio/derived/${randomUUID()}/images/0-${randomUUID()}.png`;
  f.bytes.set(key, asset.data);
  f.bytes.delete(asset.key);
  await f.pool.query('UPDATE mio_assets SET raw_key=$2 WHERE id=$1', [asset.id, key]);
  expect(await f.service.register(f.actor, group.groupId, randomUUID(), asset.id)).toMatchObject({
    operation: { state: 'succeeded' },
    material: { sourceAssetId: asset.id },
  });
});

it('does not erase a registering entity locally or publish a late remote ID after its original lease expires', async () => {
  const f = await fixture(),
    group = await f.create(),
    asset = await f.asset();
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  f.override(async (action) => {
    if (action === 'CreateAsset') {
      entered.resolve();
      await release.promise;
    }
    return;
  });
  const pending = f.service.register(f.actor, group.groupId, randomUUID(), asset.id);
  await entered.promise;
  const row = (
    await f.pool.query("SELECT * FROM mio_materials WHERE owner_id=$1 AND state='registering'", [
      f.actor.userId,
    ])
  ).rows[0];
  await expect(
    f.service.remove(f.actor, 'material', row.id, randomUUID(), row.revision, 'local'),
  ).rejects.toMatchObject({ code: 'MATERIAL_BUSY' });
  await f.pool.query(
    "UPDATE mio_material_operations SET lease_until=clock_timestamp()-interval '1 second' WHERE target_material_id=$1",
    [row.id],
  );
  expect((await f.store.ownedGroup(f.actor.userId, group.groupId)).sync_lease_id).toBeNull();
  release.resolve();
  const result = await pending;
  expect(result.operation.state).toBe('unknown');
  expect(await f.upstreamAsset(row.id)).toBeUndefined();
  expect(await f.service.operation(f.actor, result.operation.operationId)).toHaveProperty(
    'state',
    'succeeded',
  );
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=CreateAsset&')),
  ).toHaveLength(1);
});

it.each(['creating', 'unknown', 'succeeded'])(
  'rechecks a registration that became %s during ListAssets before importing its page',
  async (state) => {
    const f = await fixture(),
      group = await f.create(),
      asset = await f.asset();
    f.add(group.upstreamId, 99, 'Processing');
    await f.service.sync(f.actor, group.groupId);
    const [existing] = await f.store.materials(f.actor.userId, group.groupId, 10);
    const listing = Promise.withResolvers<void>(),
      returnPage = Promise.withResolvers<void>();
    const creating = Promise.withResolvers<void>(),
      returnId = Promise.withResolvers<void>();
    f.override(async (action) => {
      if (action === 'ListAssets') {
        listing.resolve();
        await returnPage.promise;
      }
      if (action === 'CreateAsset') {
        const Id = f.add(group.upstreamId, 100, 'Processing');
        creating.resolve();
        if (state === 'creating') await returnId.promise;
        if (state === 'unknown') throw new Error('LOST_ID');
        return envelope(action, { Id });
      }
      return;
    });
    const sync = f.service.sync(f.actor, group.groupId);
    await listing.promise;
    const lease = (await f.store.ownedGroup(f.actor.userId, group.groupId)).sync_lease_id;
    expect(lease).toBeTruthy();
    const requestId = randomUUID();
    const register = f.service.register(f.actor, group.groupId, requestId, asset.id);
    try {
      if (state === 'creating') await creating.promise;
      else expect((await register).operation.state).toBe(state);
      expect((await f.service.refresh(f.actor, existing!.id)).state).toBe('processing');
      expect((await f.store.ownedGroup(f.actor.userId, group.groupId)).sync_lease_id).toBe(lease);
      returnPage.resolve();
      if (state === 'succeeded') expect((await sync).syncedCount).toBe(2);
      else {
        await expect(sync).rejects.toMatchObject({ code: 'MATERIAL_BUSY' });
        expect(await f.store.ownedGroup(f.actor.userId, group.groupId)).toMatchObject({
          last_sync_status: 'failed',
          last_sync_error_code: 'MATERIAL_BUSY',
          sync_lease_id: null,
        });
      }
      const rows = await f.store.materials(f.actor.userId, group.groupId, 10);
      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row.id !== existing!.id)).toMatchObject({
        source_asset_id: asset.id,
        state:
          state === 'succeeded' ? 'processing' : state === 'creating' ? 'registering' : 'unknown',
      });
    } finally {
      returnPage.resolve();
      returnId.resolve();
      await Promise.allSettled([register, sync]);
    }
    if (state === 'unknown') {
      const another = await f.asset();
      f.override(undefined);
      expect(
        (await f.service.register(f.actor, group.groupId, randomUUID(), another.id)).operation
          .state,
      ).toBe('succeeded');
      await expect(f.service.sync(f.actor, group.groupId)).rejects.toMatchObject({
        code: 'MATERIAL_BUSY',
      });
      expect(
        (await f.service.register(f.actor, group.groupId, requestId, asset.id)).operation.state,
      ).toBe('unknown');
      expect(
        f.transport.mock.calls.filter(([url]) => String(url).includes('Action=CreateAsset&')),
      ).toHaveLength(2);
    } else expect((await register).operation.state).toBe('succeeded');
  },
);

it('blocks registration for an unresolved group operation even if the group is still ready', async () => {
  const f = await fixture(),
    group = await f.create(),
    asset = await f.asset();
  await f.pool.query(
    "UPDATE mio_material_operations SET state='unknown' WHERE target_group_id=$1 AND target_material_id IS NULL",
    [group.groupId],
  );
  await expect(
    f.service.register(f.actor, group.groupId, randomUUID(), asset.id),
  ).rejects.toMatchObject({ code: 'MATERIAL_BUSY' });
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=CreateAsset&')),
  ).toHaveLength(0);
});

it('blocks sync from importing an unknown pending registration as a second remote-only material', async () => {
  const f = await fixture(),
    group = await f.create(),
    asset = await f.asset();
  await f.pool.query(
    "CREATE FUNCTION fail_registered_mapping() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.upstream_asset_id IS NOT NULL THEN RAISE EXCEPTION 'mapping'; END IF; RETURN NEW; END $$",
  );
  await f.pool.query(
    'CREATE TRIGGER fail_mapping BEFORE INSERT OR UPDATE ON mio_material_asset_bindings FOR EACH ROW EXECUTE FUNCTION fail_registered_mapping()',
  );
  const result = await f.service.register(f.actor, group.groupId, randomUUID(), asset.id);
  expect(result.operation.state).toBe('unknown');
  await f.pool.query('DROP TRIGGER fail_mapping ON mio_material_asset_bindings');
  const calls = f.transport.mock.calls.length;
  await expect(f.service.sync(f.actor, group.groupId)).rejects.toMatchObject({
    code: 'MATERIAL_BUSY',
  });
  expect(f.transport).toHaveBeenCalledTimes(calls);
  expect(await f.service.operation(f.actor, result.operation.operationId)).toHaveProperty(
    'state',
    'succeeded',
  );
  await f.service.sync(f.actor, group.groupId);
  expect(
    (await f.pool.query('SELECT count(*) FROM mio_materials WHERE group_id=$1', [group.groupId]))
      .rows[0].count,
  ).toBe('1');
});
