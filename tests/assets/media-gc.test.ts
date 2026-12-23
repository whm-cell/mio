import { createHash, randomUUID } from 'node:crypto';
import { mediaObjectPrefix, parseMediaRequest, parseMediaResult } from '@mio/compute-contracts';
import type { MediaInputSnapshot, MediaManifest } from '@mio/compute-contracts';
import { Client } from 'pg';
import { MediaStore } from '../../src/compute/media/store.ts';
import { expect, test, vi } from 'vitest';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import {
  createMediaAssetGc,
  createAssetGc,
  enqueueAssetGc,
  rememberAssetObjects,
} from '../../src/assets/gc.ts';
import { readImageRecovery } from '../../src/canvas/execution-store.ts';
import { VideoGenerationStore } from '../../src/generations/video/store.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { releaseGenerationInputs, StorageAccounting } from '../../src/assets/storage-store.ts';
import { defaultStoragePolicy } from '../../src/assets/storage.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { checkUploadCanvas } from '../../src/canvas/media-bindings.ts';
import { readMediaGcConfig } from '../../src/assets/config.ts';
import {
  replaceAssetHolders,
  replaceBusinessAssetReference,
} from '../../src/asset-library/references.ts';
import { document, node, serveCanvas } from '../canvas/fixture.ts';
import { DramaDatabase } from '../../src/drama/database.ts';
import { ProjectStore } from '../../src/drama/projects.ts';
import { EpisodeStore } from '../../src/drama/episodes.ts';
import { CopyStore } from '../../src/drama/copies.ts';
import { syncDramaReferences } from '../../src/drama/references.ts';
import { libraryFixture } from '../asset-library/fixture.ts';

async function gcFixture(compute = false) {
  const f = await libraryFixture(compute);
  const cloud = new Set<string>();
  const deletion = vi.fn(async (key: string) => {
    cloud.delete(key);
  });
  const head = vi.fn(async (key: string) => {
    if (!cloud.has(key)) throw Object.assign(new Error('absent'), { statusCode: 404 });
    return { size: 42, etag: 'same' };
  });
  Object.assign(f.objects, { hasPendingWrites: () => false, delete: deletion, head });
  const domain = new AccountDomainStore(f.pool);
  const gc = createMediaAssetGc(domain, f.objects, [], true);
  const dry = createMediaAssetGc(domain, f.objects, [], false);
  const key = async (id: string) => {
    const raw = (
      await f.pool.query<{ raw_key: string }>('SELECT raw_key FROM mio_assets WHERE id=$1', [id])
    ).rows[0]!.raw_key;
    cloud.add(raw);
    return raw;
  };
  const journal = async (key: string) =>
    (
      await f.pool.query<{ state: string; attempts: number; media_asset_id: string | null }>(
        'SELECT state,attempts,media_asset_id FROM mio_asset_gc_objects WHERE object_key=$1',
        [key],
      )
    ).rows[0];
  return { ...f, domain, gc, dry, cloud, deletion, head, key, journal };
}

const signal = () => AbortSignal.timeout(5000);

test('dry-run distinguishes held and unreferenced recorded media without closing subsequent binds', async () => {
  const f = await gcFixture();
  const unheld = await f.asset();
  const key = await f.key(unheld);
  const h = await f.history();
  const audit = await f.dry.scan();
  expect(audit.candidates).toEqual([
    { assetId: unheld, ownerId: f.ownerId, exactObjectKeys: [key] },
  ]);
  expect(audit.observations).toEqual(
    expect.arrayContaining([
      { assetId: unheld, ownerId: f.ownerId, outcome: 'candidate' },
      { assetId: h.input.assetId, ownerId: f.ownerId, outcome: 'held' },
    ]),
  );
  const unresolved = createMediaAssetGc(
    f.domain,
    f.objects,
    [
      {
        type: 'conversation',
        async read() {
          return [{ type: 'conversation', id: 'active', assetIds: null }];
        },
      },
    ],
    true,
  );
  expect(
    (await unresolved.scan()).observations.every(({ outcome }) => outcome === 'unavailable'),
  ).toBe(true);
  expect(await f.journal(key)).toBeUndefined();
  expect(f.deletion).not.toHaveBeenCalled();
  await f.transaction((client) =>
    replaceAssetHolders(client, f.ownerId, [
      { type: 'audio_record', id: randomUUID(), assetIds: [unheld] },
    ]),
  );
  expect(await f.gc.inspect(f.ownerId, unheld)).toBeNull();
});

test('clear, independent canvas occurrences, an archived project and a retained regular copy hold identical bytes until final release', async () => {
  const f = await gcFixture();
  const h = await f.history();
  const assetId = h.input.assetId;
  const rawKey = await f.key(assetId);
  const copy = (
    await f.store.personal.save(f.ownerId, {
      requestId: randomUUID(),
      targetFolderId: null,
      sources: [{ kind: 'generation_history', historyId: h.historyId }],
    })
  ).items[0]!;
  const other = await f.history();
  const canvas = await f.canvas();
  const archive = { type: 'drama_project' as const, id: randomUUID() };
  const reference = (
    context: typeof canvas | typeof archive,
    positionId: string,
    assetIds: string[],
  ) =>
    f.transaction((client) =>
      replaceBusinessAssetReference(client, f.ownerId, { context, positionId, assetIds }),
    );
  await reference(canvas, 'result:node-a', [assetId]);
  await reference(canvas, 'result:node-b:old', [assetId]);
  await reference(canvas, 'result:node-b:now', [other.input.assetId]);
  await reference(archive, 'episode/archived/creation-form/slot', [assetId]);
  await f.store.history.delete(f.ownerId, { requestId: randomUUID(), historyIds: [h.historyId] });
  expect(await f.store.recycle.empty(f.ownerId, randomUUID())).toEqual({ purgedBatchCount: 1 });
  const retained = async () => {
    expect(await f.gc.inspect(f.ownerId, assetId)).toBeNull();
    expect(f.cloud.has(rawKey)).toBe(true);
  };
  await retained();
  await reference(canvas, 'result:node-a', []);
  expect(
    (
      await f.call('/api/v1/downloads/resolve', {
        source: {
          kind: 'business_reference',
          context: canvas,
          positionId: 'result:node-b:old',
          assetId,
        },
      })
    ).status,
  ).toBe(200);
  await retained();
  await reference(canvas, 'result:node-b:old', []);
  await retained();
  await reference(archive, 'episode/archived/creation-form/slot', []);
  await retained();
  expect(
    (
      await f.call('/api/v1/downloads/resolve', {
        source: { kind: 'item', libraryItemId: copy.libraryItemId },
      })
    ).status,
  ).toBe(200);
  const last = await f.store.personal.operate(f.ownerId, 'deletions', {
    requestId: randomUUID(),
    targetFolderId: null,
    items: [{ kind: 'item', libraryItemId: copy.libraryItemId, baseRevision: copy.revision }],
  });
  await retained();
  await f.store.recycle.purge(f.ownerId, {
    requestId: randomUUID(),
    batchIds: last.recycleBatchIds,
  });
  expect(await f.gc.inspect(f.ownerId, assetId)).toEqual({
    assetId,
    ownerId: f.ownerId,
    exactObjectKeys: [rawKey],
  });
  expect(await f.gc.collect(f.ownerId, signal())).toEqual({ done: true, remaining: 0 });
  expect(f.deletion).toHaveBeenCalledExactlyOnceWith(rawKey, expect.any(AbortSignal));
  expect(f.cloud.has(rawKey)).toBe(false);
  expect(await f.gc.inspect(f.ownerId, other.input.assetId)).toBeNull();
});

test('expired frozen batches release eligibility while an unexpired or work-held neighbor remains protected', async () => {
  const f = await gcFixture();
  const a = await f.history();
  const b = await f.history();
  const deleted = await f.store.history.delete(f.ownerId, {
    requestId: randomUUID(),
    historyIds: [a.historyId, b.historyId],
  });
  for (const h of [a, b]) expect(await f.gc.inspect(f.ownerId, h.input.assetId)).toBeNull();
  await f.pool.query(
    `UPDATE mio_recycle_batches SET deleted_at=statement_timestamp()-interval '30 days',expires_at=statement_timestamp()
    WHERE owner_id=$1`,
    [f.ownerId],
  );
  await f.transaction((client) =>
    replaceAssetHolders(client, f.ownerId, [
      { type: 'canvas:' + randomUUID(), id: 'slot:legacy', assetIds: [b.input.assetId] },
    ]),
  );
  expect(await f.gc.inspect(f.ownerId, a.input.assetId)).toMatchObject({
    assetId: a.input.assetId,
  });
  expect(await f.gc.inspect(f.ownerId, b.input.assetId)).toBeNull();
  await expect(
    f.store.recycle.restore(f.ownerId, {
      requestId: randomUUID(),
      batchIds: [deleted.items[0]!.recycleBatchId],
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(await f.store.recycle.expire()).toBe(2);
  expect(await f.gc.collect(f.ownerId, signal())).toEqual({ done: true, remaining: 0 });
});

test('the first committed binding or claim wins under competing transactions and old erasure cannot reset its lease', async () => {
  const f = await gcFixture();
  const assetId = await f.asset();
  const key = await f.key(assetId);
  const ctx = { type: 'canvas' as const, id: randomUUID() };
  const put = (ids: string[]) => ({ context: ctx, positionId: 'slot:independent', assetIds: ids });
  const won = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const binding = f.transaction(async (client) => {
    await replaceBusinessAssetReference(client, f.ownerId, put([assetId]));
    won.resolve();
    await release.promise;
  });
  await won.promise;
  const pending = f.gc.inspect(f.ownerId, assetId);
  release.resolve();
  await binding;
  expect(await pending).toBeNull();
  await f.transaction((client) => replaceBusinessAssetReference(client, f.ownerId, put([])));
  expect(await f.gc.inspect(f.ownerId, assetId)).toMatchObject({ assetId });
  await expect(
    f.transaction((client) => replaceBusinessAssetReference(client, f.ownerId, put([assetId]))),
  ).rejects.toMatchObject({ status: 404, code: 'ASSET_NOT_FOUND' });
  await expect(new AssetStore(f.pool).owned(assetId, f.ownerId)).rejects.toMatchObject({
    status: 404,
    code: 'ASSET_NOT_FOUND',
  });
  await f.gc.collect(f.ownerId, signal());
  await f.domain.transaction(f.ownerId, (client) => enqueueAssetGc(client, f.ownerId, [key]));
  expect(await f.journal(key)).toEqual({ state: 'deleted', attempts: 0, media_asset_id: assetId });
  expect(await createAssetGc(f.domain, f.objects, true).collect(f.ownerId, signal())).toEqual({
    done: true,
    remaining: 0,
  });
  expect(f.deletion).toHaveBeenCalledTimes(1);
});

test.each(['lost COS delete response', 'database interruption after deletion'])(
  'resumes %s using the same claimed key',
  async (failure) => {
    const f = await gcFixture();
    const assetId = await f.asset();
    const key = await f.key(assetId);
    const undisturbed = await f.key(await f.asset());
    if (failure === 'lost COS delete response')
      f.deletion.mockImplementationOnce(async (key) => {
        f.cloud.delete(key);
        throw new Error('synthetic timeout');
      });
    else
      await f.pool.query(`CREATE FUNCTION reject_gc_ack() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN RAISE EXCEPTION 'synthetic disconnect after cloud deletion'; END $$;
     CREATE TRIGGER reject_gc_ack BEFORE UPDATE ON mio_asset_gc_objects
       FOR EACH ROW WHEN(NEW.state='deleted') EXECUTE FUNCTION reject_gc_ack()`);
    expect(await f.gc.inspect(f.ownerId, assetId)).toMatchObject({ exactObjectKeys: [key] });
    await expect(f.gc.collect(f.ownerId, signal())).rejects.toThrow(/synthetic/);
    expect(await f.journal(key)).toEqual({
      state: 'pending',
      attempts: 1,
      media_asset_id: assetId,
    });
    expect(f.cloud.has(undisturbed)).toBe(true);
    if (failure.startsWith('database'))
      await f.pool.query('DROP TRIGGER reject_gc_ack ON mio_asset_gc_objects');
    await f.pool.query(
      'UPDATE mio_asset_gc_objects SET next_attempt_at=now() WHERE object_key=$1',
      [key],
    );
    expect(await f.gc.collect(f.ownerId, signal())).toEqual({ done: true, remaining: 0 });
    expect(await f.journal(key)).toEqual({
      state: 'deleted',
      attempts: 0,
      media_asset_id: assetId,
    });
    expect(f.deletion.mock.calls.map(([key]) => key)).toEqual([key]);
  },
);

test.each(['registered', 'held'] as const)(
  'freezes the exact %s WebP thumbnail together with its source and preserves other assets',
  async (state) => {
    const f = await gcFixture();
    const assetId = await f.asset();
    const raw = await f.key(assetId);
    const thumbnail = `mio/thumbnails/${assetId}.webp`;
    const neighbor = `mio/thumbnails/${await f.asset()}.webp`;
    f.cloud.add(thumbnail);
    f.cloud.add(neighbor);
    await f.transaction((client) => rememberAssetObjects(client, f.ownerId, [thumbnail, neighbor]));
    if (state === 'registered')
      await f.pool.query(
        `INSERT INTO mio_asset_thumbnails(asset_id,owner_id,thumbnail_key,content_type,size_bytes,width,height)
        VALUES ($1,$2,$3,'image/webp',42,480,320)`,
        [assetId, f.ownerId, thumbnail],
      );
    const keys = [raw, thumbnail].sort();
    expect(await f.dry.inspect(f.ownerId, assetId)).toMatchObject({ exactObjectKeys: keys });
    expect((await f.journal(thumbnail))?.state).toBe('held');
    expect((await f.pool.query('SELECT * FROM mio_asset_thumbnails')).rowCount).toBe(
      state === 'registered' ? 1 : 0,
    );
    expect(await f.gc.inspect(f.ownerId, assetId)).toMatchObject({ exactObjectKeys: keys });
    expect(await f.journal(thumbnail)).toMatchObject({ state: 'pending', media_asset_id: assetId });
    expect((await f.pool.query('SELECT * FROM mio_asset_thumbnails')).rowCount).toBe(0);
    expect(await f.gc.collect(f.ownerId, signal())).toEqual({ done: true, remaining: 0 });
    expect(f.cloud).toEqual(new Set([neighbor]));
    expect((await f.journal(thumbnail))?.state).toBe('deleted');
  },
);

test.each([
  ['composition.render', 'composition.mp4'],
  ['video.mix', 'mix.mp4'],
] as const)(
  'keeps the %s poster related until the primary, poster and manifest can be collected',
  async (operation, name) => {
    const f = await gcFixture(true);
    const jobId = randomUUID(),
      attemptId = randomUUID(),
      commandId = randomUUID();
    const primary = randomUUID(),
      poster = randomUUID();
    const prefix = mediaObjectPrefix(jobId, attemptId);
    const manifest = prefix + 'manifest.json';
    await f.pool.query(
      `INSERT INTO mio_media_jobs(id,owner_id,request_id,request_hash,operation,parameters,inputs,profile,state,attempt,attempt_id,command_id)
    VALUES($1,$2,$3,'test',$6,'{}','[]','standard-media','succeeded',1,$4,$5)`,
      [jobId, f.ownerId, randomUUID(), attemptId, commandId, operation],
    );
    for (const [index, id, filename, role, type, storage] of [
      [0, primary, name, 'primary', 'video/mp4', 'content'],
      [1, poster, 'poster.jpg', 'poster', 'image/jpeg', 'internal'],
    ] as const) {
      const key = prefix + filename;
      await f.pool.query(
        `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,raw_key,state,asset_kind,storage_class,expires_at)
      VALUES($1,$2,$3,$4,42,$5,'ready','derived',$6,now())`,
        [id, f.ownerId, filename, type, key, storage],
      );
      await f.pool.query(
        `INSERT INTO mio_media_files(asset_id,job_id,name,role,object_key,size_bytes,etag,sha256,content_type,ordinal)
      VALUES($1,$2,$3,$4,$5,42,'etag',$6,$7,$8)`,
        [id, jobId, filename, role, key, 'a'.repeat(64), type, index],
      );
      f.cloud.add(key);
    }
    f.cloud.add(manifest);
    await f.pool.query('INSERT INTO mio_media_inbox(id,payload) VALUES($1,$2)', [
      randomUUID(),
      { jobId, attemptId, commandId, state: 'succeeded', manifest: { key: manifest } },
    ]);
    const h = await f.history({ assetId: primary, mediaType: 'video' });
    const related = { assetId: poster, ownerId: f.ownerId, outcome: 'related' };
    expect((await f.dry.scan()).observations).toContainEqual(related);
    expect(await f.gc.inspect(f.ownerId, poster)).toBeNull();
    expect(await f.gc.inspect(f.ownerId, primary)).toBeNull();
    const hold = { type: 'canvas:' + randomUUID(), id: 'result:retained', assetIds: [poster] };
    await f.transaction((client) => replaceAssetHolders(client, f.ownerId, [hold]));
    expect((await f.dry.scan()).observations).toContainEqual(related);
    await f.store.history.delete(f.ownerId, { requestId: randomUUID(), historyIds: [h.historyId] });
    await f.store.recycle.empty(f.ownerId, randomUUID());
    expect(await f.gc.inspect(f.ownerId, primary)).toBeNull();
    await f.transaction((client) =>
      replaceAssetHolders(client, f.ownerId, [{ ...hold, assetIds: [] }]),
    );
    const frozen = await f.gc.inspect(f.ownerId, primary);
    expect(frozen?.exactObjectKeys).toEqual(
      [prefix + name, manifest, prefix + 'poster.jpg'].sort(),
    );
    await f.gc.collect(f.ownerId, signal());
    expect(f.cloud.size).toBe(0);
    for (const key of frozen!.exactObjectKeys)
      expect(await f.journal(key)).toMatchObject({ state: 'deleted', media_asset_id: primary });
  },
);

test('freezes both poster and ordinary HLS packages using registered files and their current attempt receipts', async () => {
  const f = await gcFixture(true);
  const assetId = await f.asset(f.ownerId, 'video/mp4');
  const raw = await f.key(assetId);
  const outputs = [
    ['preview.mp4', 'preview', 'video/mp4'],
    ['poster.jpg', 'poster', 'image/jpeg'],
    ['main.m3u8', 'hls', 'application/vnd.apple.mpegurl'],
    ['part/chunk.m3u8', 'hls', 'application/vnd.apple.mpegurl'],
    ['part/chunk0.ts', 'segment', 'video/mp2t'],
  ] as const;
  const transferred = [{ assetId, key: raw }];
  const receipts = [];
  const unrelated = [];
  for (const profile of ['ordinary', 'poster'] as const) {
    const jobId = randomUUID(),
      attemptId = randomUUID(),
      commandId = randomUUID(),
      requestId = randomUUID();
    const prefix = mediaObjectPrefix(jobId, attemptId);
    const receipt = prefix + 'manifest.json';
    receipts.push(receipt);
    await f.pool.query(
      `INSERT INTO mio_media_jobs(id,owner_id,request_id,request_hash,operation,
      parameters,inputs,profile,state,attempt,attempt_id,command_id)
    VALUES($1,$2,$3,'test','video.derivatives',$7,$4,'standard-media','succeeded',1,$5,$6)`,
      [
        jobId,
        f.ownerId,
        requestId,
        JSON.stringify([{ assetId, key: raw }]),
        attemptId,
        commandId,
        { profile },
      ],
    );
    await f.pool.query(
      `INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile,request_id,job_id)
      VALUES($1,$2,$3,$4,$5)`,
      [assetId, f.ownerId, profile, requestId, jobId],
    );
    const files = profile === 'poster' ? [outputs[1]] : outputs;
    for (const [index, [name, role, mime]] of files.entries()) {
      const id = randomUUID(),
        key = prefix + name;
      await f.pool.query(
        `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,raw_key,state,asset_kind,storage_class,expires_at,staging_deleted_at)
      VALUES($1,$2,$3,$4,42,$5,'ready','derived','internal',now(),now())`,
        [id, f.ownerId, name, mime, key],
      );
      await f.pool.query(
        `INSERT INTO mio_media_files(asset_id,job_id,name,role,object_key,size_bytes,etag,sha256,content_type,ordinal)
      VALUES($1,$2,$3,$4,$5,42,'etag',$6,$7,$8)`,
        [id, jobId, name, role, key, 'a'.repeat(64), mime, index],
      );
      f.cloud.add(key);
      transferred.push({ assetId: id, key });
    }
    f.cloud.add(receipt);
    unrelated.push(prefix + 'unregistered.ts');
    f.cloud.add(prefix + 'unregistered.ts');
    await f.pool.query('INSERT INTO mio_media_inbox(id,payload) VALUES($1,$2)', [
      randomUUID(),
      JSON.stringify({
        jobId,
        attemptId,
        commandId,
        state: 'succeeded',
        manifest: { key: receipt },
        _verificationErrors: ['earlier lost receipt before confirmed replay'],
      }),
    ]);
  }
  const clip = transferred[1]!;
  expect(await f.gc.inspect(f.ownerId, clip.assetId)).toBeNull();
  const held = { type: 'canvas:' + randomUUID(), id: 'result:retained', assetIds: [clip.assetId] };
  await f.transaction((client) => replaceAssetHolders(client, f.ownerId, [held]));
  expect((await f.dry.scan()).observations).toContainEqual({
    assetId: clip.assetId,
    ownerId: f.ownerId,
    outcome: 'related',
  });
  expect(await f.gc.inspect(f.ownerId, assetId)).toBeNull();
  await f.transaction((client) =>
    replaceAssetHolders(client, f.ownerId, [{ ...held, assetIds: [] }]),
  );
  const frozen = (await f.gc.inspect(f.ownerId, assetId))!;
  expect(frozen.exactObjectKeys).toEqual(
    [...transferred.map(({ key }) => key), ...receipts].sort(),
  );
  expect((await f.pool.query('SELECT * FROM mio_asset_derivative_intents')).rowCount).toBe(0);
  await f.gc.collect(f.ownerId, signal());
  expect(f.cloud).toEqual(new Set(unrelated));
  expect(
    (await f.pool.query('SELECT DISTINCT media_asset_id,state FROM mio_asset_gc_objects')).rows,
  ).toEqual([{ media_asset_id: assetId, state: 'deleted' }]);
});

test('ordinary physical GC opts in with a separate private COS credential identity', () => {
  const asset = {
    databaseURL: 'postgres://example.invalid/gc',
    bucket: 'bucket-12345',
    region: 'ap-test',
    secretId: 'runtime',
    secretKey: 'runtime-secret',
  };
  expect(readMediaGcConfig(asset, {})).toBeUndefined();
  expect(() => readMediaGcConfig(asset, { MIO_ASSETS_MEDIA_GC_DELETE_ENABLED: 'true' })).toThrow(
    'distinct',
  );
  expect(
    readMediaGcConfig(asset, {
      MIO_ASSETS_MEDIA_GC_DELETE_ENABLED: 'true',
      MIO_ASSETS_MEDIA_GC_COS_SECRET_ID: 'gc-id',
      MIO_ASSETS_MEDIA_GC_COS_SECRET_KEY: 'gc-key',
    }),
  ).toEqual({ ...asset, secretId: 'gc-id', secretKey: 'gc-key' });
});

test('reconnects after the actual acknowledgement connection is terminated', async () => {
  const f = await gcFixture();
  const assetId = await f.asset();
  const exactKey = await f.key(assetId);
  await f.gc.inspect(f.ownerId, assetId);
  const gateKey = parseInt(randomUUID().slice(0, 7), 16);
  await f.pool.query(`CREATE FUNCTION gc_wait_before_ack() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_advisory_xact_lock(${gateKey}); RETURN NEW; END $$;
    CREATE TRIGGER gc_wait_before_ack BEFORE UPDATE ON mio_asset_gc_objects FOR EACH ROW
    WHEN(NEW.state='deleted') EXECUTE FUNCTION gc_wait_before_ack()`);
  const gate = await f.pool.connect();
  let executing: Promise<unknown> | undefined;
  try {
    const gatePid = (
      await gate.query<{ pid: number }>(
        'SELECT pg_advisory_lock($1::bigint),pg_backend_pid() AS pid',
        [gateKey],
      )
    ).rows[0]!.pid;
    executing = f.gc.collect(f.ownerId, signal()).catch((error: unknown) => error);
    let deletionPid: number | undefined;
    await vi.waitFor(async () => {
      const { rows } = await f.pool.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity WHERE application_name=$1 AND $2::int=ANY(pg_blocking_pids(pid))`,
        [f.database.applicationName, gatePid],
      );
      expect(rows).toHaveLength(1);
      deletionPid = rows[0]!.pid;
    });
    expect(f.cloud.has(exactKey)).toBe(false);
    expect(
      (await f.pool.query('SELECT pg_terminate_backend($1) AS ended', [deletionPid])).rows,
    ).toEqual([{ ended: true }]);
  } finally {
    await gate.query('SELECT pg_advisory_unlock($1::bigint)', [gateKey]);
    gate.release();
  }
  expect(await executing).toBeInstanceOf(Error);
  expect((await f.journal(exactKey))?.state).toBe('pending');
  await f.pool.query(`DROP TRIGGER gc_wait_before_ack ON mio_asset_gc_objects;
    UPDATE mio_asset_gc_objects SET next_attempt_at=now()`);
  expect(await f.gc.collect(f.ownerId, signal())).toEqual({ done: true, remaining: 0 });
  expect(f.deletion.mock.calls.map(([key]) => key)).toEqual([exactKey]);
  expect((await f.journal(exactKey))?.state).toBe('deleted');
});

test.each(['canvas', 'drama_project'] as const)(
  'a %s task alone keeps an original alive without work access',
  async (type) => {
    const f = await gcFixture();
    const context = type === 'canvas' ? await f.canvas() : await f.drama();
    const assetId = await f.upload();
    const key = await f.key(assetId);
    const hold = (positionId: string, assetIds: string[]) =>
      f.transaction((client) =>
        replaceBusinessAssetReference(client, f.ownerId, { context, positionId, assetIds }),
      );
    const task = 'subject/' + randomUUID() + '/task/' + randomUUID();
    await hold('cover', [assetId]);
    await hold(task, [assetId]);
    await hold('cover', []);
    const accounting = new StorageAccounting(f.pool, () => defaultStoragePolicy);
    expect(await accounting.usage(f.ownerId)).toMatchObject({ usedBytes: 42, objectCount: 1 });
    expect(await f.gc.inspect(f.ownerId, assetId)).toBeNull();
    expect(
      await f.store.resolve(f.ownerId, { context, assetIds: [assetId], materialIds: [] }),
    ).toEqual([]);
    await hold(task, []);
    expect(await accounting.usage(f.ownerId)).toMatchObject({ usedBytes: 0, objectCount: 0 });
    expect(await f.gc.inspect(f.ownerId, assetId)).toMatchObject({ exactObjectKeys: [key] });
    await expect(hold('cover', [assetId])).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
    expect(await accounting.usage(f.ownerId)).toMatchObject({ usedBytes: 0, objectCount: 0 });
  },
);

test('retains a normally completed upload until a real work adopts and releases it', async () => {
  const f = await gcFixture();
  const store = new AssetStore(f.pool);
  const assetId = randomUUID(),
    lease = randomUUID();
  const created = await store.create(assetId, f.ownerId, 'native.png', 'image/png', 42);
  expect(await store.claim(assetId, f.ownerId, 'upload-etag', lease)).not.toBeNull();
  const rawKey = created.staging_key!;
  expect(rawKey).toMatch(new RegExp(`^mio/raw/${assetId}/[0-9a-f-]{36}$`));
  expect(await store.commit(assetId, f.ownerId, lease, rawKey)).not.toBeNull();
  expect(await f.gc.inspect(f.ownerId, assetId)).toBeNull();
  const relation = (context: { type: 'canvas'; id: string }, assetIds: string[]) =>
    f.transaction((client) =>
      replaceBusinessAssetReference(client, f.ownerId, {
        context,
        positionId: 'result:native',
        assetIds,
      }),
    );
  // A reserved position never goes through the domain's committed-work mutation.
  const pending = { type: 'canvas:' + randomUUID(), id: 'result:native' };
  for (const assetIds of [[assetId], []])
    await f.transaction((client) =>
      replaceAssetHolders(client, f.ownerId, [{ ...pending, assetIds }]),
    );
  expect(
    (await f.pool.query('SELECT holder_type FROM mio_asset_holders WHERE asset_id=$1', [assetId]))
      .rows,
  ).toEqual([{ holder_type: 'asset' }]);
  expect(await f.gc.inspect(f.ownerId, assetId)).toBeNull();
  const canvas = await f.canvas();
  await relation(canvas, [assetId]);
  await relation(canvas, []);
  expect(await f.gc.inspect(f.ownerId, assetId)).toMatchObject({ exactObjectKeys: [rawKey] });
});

// Pre-lease writer a07dd2cb, assets/store.ts create/claim/commit. The direct raw key is
// also staging, the original issue deadline is retained, and the ready trigger owns the bootstrap.
async function legacyScene() {
  const f = await gcFixture();
  const owner = f.ownerId;
  const accounting = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  const original = async () => {
    const id = randomUUID();
    const key = `mio/raw/${id}/${randomUUID()}`;
    await f.pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,source_etag,
      state,created_at,expires_at,staging_deleted_at)
      VALUES ($1,$2,'old.png','image/png',42,$3,$3,'"source-etag"','ready',
      '2026-12-12T09:00:00Z','2026-12-13T09:00:00Z','2026-12-12T09:05:00Z')`,
      [id, owner, key],
    );
    return { id, key };
  };
  const check = async (live: { id: string; key: string }[], bare: string[]) => {
    expect(
      (
        await f.pool.query(
          'SELECT object_key FROM mio_storage_objects WHERE owner_id=$1 ORDER BY object_key',
          [owner],
        )
      ).rows.map((r) => r.object_key),
    ).toEqual(live.map((a) => a.key).sort());
    expect(
      (
        await f.pool.query(
          "SELECT asset_id,holder_id FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='asset' ORDER BY asset_id",
          [owner],
        )
      ).rows,
    ).toEqual([...bare].sort().map((id) => ({ asset_id: id, holder_id: id })));
    expect(await accounting.usage(owner)).toMatchObject({
      objectCount: live.length,
      usedBytes: 42 * live.length,
    });
  };
  return { ...f, owner, original, check, accounting };
}

test('retires only deleted drama adoptions across cover replacement, episode removal and purge', async () => {
  const f = await legacyScene();
  const { owner, original, check } = f;
  await f.drama();
  const db = new DramaDatabase(f.pool, async () => {
    throw new Error('unexpected voice');
  });
  const projects = new ProjectStore(db),
    episodes = new EpisodeStore(db),
    copies = new CopyStore(db);
  const cover = await original(),
    replacement = await original(),
    episodeOnly = await original(),
    taskOnly = await original(),
    spare = await original();
  const all = [cover, replacement, episodeOnly, taskOnly, spare];
  await f.accounting.reconcileOwner(owner);
  await check(
    all,
    all.map((a) => a.id),
  );
  const project = await projects.create(owner, {
    requestId: randomUUID(),
    name: '旧封面',
    description: '',
    coverAssetId: cover.id,
    narratorVoiceRef: null,
    aspectRatio: '16:9',
    creationMode: 'narration',
    visualStyle: '水墨',
    language: 'zh-CN',
    notes: '',
  });
  const episode = await episodes.create(owner, project.id, {
    requestId: randomUUID(),
    episodeNumber: 1,
    title: '第一集',
    summary: '',
  });
  await db.write(owner, (client) =>
    syncDramaReferences(client, owner, project.id, [
      {
        position: { kind: 'source', id: randomUUID(), episodeId: episode.id },
        assetIds: [cover.id, episodeOnly.id],
      },
      {
        position: {
          kind: 'shot-candidate',
          id: randomUUID() + '/task/' + randomUUID(),
          episodeId: episode.id,
        },
        assetIds: [taskOnly.id],
      },
    ]),
  );
  await check(
    all,
    all.map((a) => a.id),
  );
  const changed = await projects.patch(owner, project.id, {
    baseRevision: project.revision,
    coverAssetId: replacement.id,
  });
  await check(all, [replacement.id, episodeOnly.id, taskOnly.id, spare.id]);
  expect(await f.gc.inspect(owner, cover.id)).toBeNull();
  await expect(episodes.remove(owner, episode.id, episode.revision + 1)).rejects.toMatchObject({
    code: 'REVISION_CONFLICT',
  });
  await check(all, [replacement.id, episodeOnly.id, taskOnly.id, spare.id]);
  await episodes.remove(owner, episode.id, episode.revision);
  const left = [replacement, taskOnly, spare];
  await check(
    left,
    left.map((a) => a.id),
  );
  for (const a of [cover, episodeOnly])
    expect(await f.gc.inspect(owner, a.id)).toMatchObject({ exactObjectKeys: [a.key] });
  const copy = await copies.create(owner, project.id, {
    baseRevision: changed.revision,
    requestId: randomUUID(),
  });
  await check(
    left,
    left.map((a) => a.id),
  );
  const archived = await projects.archive(owner, project.id, changed.revision);
  await copies.round();
  expect((await copies.get(owner, copy.id)).state).toBe('failed');
  expect(
    (
      await f.pool.query('SELECT 1 FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2', [
        owner,
        'drama_project:' + copy.projectId,
      ])
    ).rows,
  ).toEqual([]);
  await check(
    left,
    left.map((a) => a.id),
  );
  const purge = { baseRevision: archived.revision, requestId: randomUUID() };
  const receipt = await projects.purge(owner, project.id, purge);
  expect(await projects.purge(owner, project.id, purge)).toEqual(receipt);
  expect(await f.gc.inspect(owner, replacement.id)).toMatchObject({
    exactObjectKeys: [replacement.key],
  });
  await check([taskOnly, spare], [taskOnly.id, spare.id]);
  for (const a of [taskOnly, spare]) expect(await f.gc.inspect(owner, a.id)).toBeNull();
});

test.each(['save', 'purge'])(
  'uses actual canvas input and result removals to retire old overlapping bootstraps on %s',
  async (method) => {
    const f = await legacyScene();
    const { owner, original, check } = f;
    const api = await serveCanvas(f.database.url, f.actor, f.otherId, false, f);
    const { projectId, firstCanvasId } = await api.project();
    const source = await original(),
      result = await original(),
      spare = await original();
    const path = 'canvases/' + firstCanvasId;
    const patch = (baseRevision: number, records: ReturnType<typeof node>[]) =>
      api.request(path, 'PATCH', {
        requestId: randomUUID(),
        baseRevision,
        document: document(records),
      });
    const input = node('source', 'image', { assetId: source.id });
    expect(
      (
        await patch(0, [
          input,
          node('second', 'image', { assetId: source.id }),
          node('output', 'image'),
        ])
      ).status,
    ).toBe(200);
    expect(
      (
        await api.request(path + '/nodes/output/results', 'POST', {
          requestId: randomUUID(),
          expectedOutputVersion: 0,
          assetId: result.id,
        })
      ).status,
    ).toBe(201);
    await check([source, result, spare], [spare.id]);
    // Historical setup v1 could have inserted a bootstrap alongside already-persisted holds.
    await f.pool.query(
      `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
    SELECT owner_id,id,'asset',id::text FROM mio_assets WHERE owner_id=$1 AND id=ANY($2::uuid[])`,
      [owner, [source.id, result.id]],
    );
    await check([source, result, spare], [source.id, result.id, spare.id]);
    if (method === 'save') {
      expect((await patch(1, [input])).status).toBe(200);
      await check([source, spare], [spare.id]);
      expect(await f.gc.inspect(owner, source.id)).toBeNull();
      expect((await patch(2, [])).status).toBe(200);
    } else {
      expect(
        (
          await api.request('canvas-projects/' + projectId + '/purge', 'POST', {
            requestId: randomUUID(),
          })
        ).status,
      ).toBe(200);
    }
    await check([spare], [spare.id]);
    for (const a of [source, result])
      expect(await f.gc.inspect(owner, a.id)).toMatchObject({ exactObjectKeys: [a.key] });
    expect(await f.gc.inspect(owner, spare.id)).toBeNull();
  },
);

test('keeps ordinary claims reserved for the dedicated collector through disabled mode and process restart', async () => {
  const f = await gcFixture();
  const assetId = await f.asset();
  const key = await f.key(assetId);
  expect(await f.gc.inspect(f.ownerId, assetId)).toMatchObject({ exactObjectKeys: [key] });
  const accountRemove = vi.fn(async () => {
    throw new Error('wrong credential');
  });
  const legacy = createAssetGc(f.domain, { ...f.objects, delete: accountRemove }, true);
  await legacy.enqueue(f.ownerId, [key]);
  expect(await legacy.collect(f.ownerId, signal())).toEqual({ done: false, remaining: 1 });
  expect(accountRemove).not.toHaveBeenCalled();
  expect(f.head).not.toHaveBeenCalled();
  await expect(f.dry.collect(f.ownerId, signal())).rejects.toThrow('ASSET_GC_NOT_READY');
  expect(f.cloud.has(key)).toBe(true);
  const restarted = createMediaAssetGc(new AccountDomainStore(f.pool), f.objects, [], true);
  expect(await restarted.collect(f.ownerId, signal())).toEqual({ done: true, remaining: 0 });
  expect(f.deletion).toHaveBeenCalledExactlyOnceWith(key, expect.any(AbortSignal));
  expect(await legacy.collect(f.ownerId, signal())).toEqual({ done: true, remaining: 0 });
  expect(accountRemove).not.toHaveBeenCalled();
});

test.each([
  { operation: 'audio.waveform', mediaType: 'audio', inputCount: 1, data: { waveform: [0] } },
  { operation: 'scenes.detect', mediaType: 'video', inputCount: 1, data: { scenes: [] } },
  { operation: 'audio.concat', mediaType: 'audio', inputCount: 2, data: {} },
] as const)(
  'reclaims the exact $operation receipt manifest with zero outputs after its final input',
  async (scenario) => {
    const f = await gcFixture(true);
    const store = new MediaStore(f.pool);
    const histories = [];
    const inputs: MediaInputSnapshot[] = [];
    for (let i = 0; i < scenario.inputCount; i++) {
      const audio = scenario.mediaType === 'audio';
      const history = await f.history({
        producerKind: audio ? 'audio_tts' : 'video',
        mediaType: scenario.mediaType,
        assetId: await f.asset(f.ownerId, audio ? 'audio/wav' : 'video/mp4'),
      });
      histories.push(history);
      inputs.push({
        assetId: history.input.assetId,
        key: await f.key(history.input.assetId),
        sizeBytes: 42,
        etag: 'test',
      });
    }
    const { job } = await store.create(
      f.ownerId,
      parseMediaRequest({
        operation: scenario.operation,
        requestId: randomUUID(),
        inputs: inputs.map(({ assetId }) => ({ assetId })),
        parameters: {},
      }),
      inputs,
    );
    const prefix = mediaObjectPrefix(job.id, job.attempt_id);
    const manifest = prefix + 'manifest.json';
    const unrelated = prefix + 'unregistered.json';
    f.cloud.add(manifest);
    f.cloud.add(unrelated);
    const payload: MediaManifest = {
      version: 1,
      jobId: job.id,
      attemptId: job.attempt_id,
      profile: 'standard-media',
      operation: scenario.operation,
      files: [],
      data: structuredClone(scenario.data) as MediaManifest['data'],
    };
    const body = JSON.stringify(payload);
    const receipt = {
      version: 1,
      type: 'media.result',
      messageId: randomUUID(),
      jobId: job.id,
      attemptId: job.attempt_id,
      commandId: job.command_id,
      attempt: job.attempt,
      state: 'succeeded',
      manifest: {
        key: manifest,
        sizeBytes: Buffer.byteLength(body),
        etag: 'test',
        sha256: createHash('sha256').update(body).digest('hex'),
      },
    };
    await store.accept(
      parseMediaResult({ ...receipt, messageId: randomUUID(), commandId: randomUUID() }),
      payload,
    );
    await store.accept(parseMediaResult(receipt), payload);
    expect((await store.ownerView(job.id, f.ownerId))?.state).toBe('succeeded');
    expect(
      (await f.pool.query('SELECT 1 FROM mio_media_files WHERE job_id=$1', [job.id])).rowCount,
    ).toBe(0);
    const crossDatabase = scenario.operation === 'audio.waveform';
    const auditor = crossDatabase
      ? createMediaAssetGc(
          f.domain,
          f.objects,
          [
            {
              type: 'conversation',
              read: async () => [
                {
                  type: 'conversation',
                  id: job.id,
                  assetIds: inputs.map(({ assetId }) => assetId),
                },
              ],
            },
          ],
          false,
        )
      : f.dry;
    const queries = vi.spyOn(Client.prototype, 'query');
    try {
      const { observations } = await auditor.scan();
      expect(observations).toEqual(
        expect.arrayContaining(
          inputs.map(({ assetId }) => ({ assetId, ownerId: f.ownerId, outcome: 'held' })),
        ),
      );
      const sql = queries.mock.calls.flatMap(([statement]) =>
        typeof statement === 'string' ? [statement] : [],
      );
      const locked = sql.findIndex(
        (statement) =>
          statement.includes("id=$2 AND state='ready'") && statement.includes('FOR UPDATE'),
      );
      const commit = sql.lastIndexOf('COMMIT');
      expect(locked).toBeGreaterThanOrEqual(0);
      expect(commit).toBeGreaterThan(locked);
      const work = sql.slice(locked + 1, commit);
      const packReads = work.filter(
        (statement) =>
          statement.includes('WITH RECURSIVE linked') || statement.includes('mio_media_inbox'),
      );
      expect(work.filter((statement) => statement.includes('mio_asset_history'))).toHaveLength(
        crossDatabase ? 0 : inputs.length,
      );
      expect(packReads).toHaveLength(0);
      process.stdout.write(
        `Held ${scenario.operation} inputs used ${work.length} SQL statements after the first asset lock, ${packReads.length} pack or inbox reads\n`,
      );
    } finally {
      queries.mockRestore();
    }
    for (const [index, input] of inputs.entries()) {
      expect(await f.gc.inspect(f.ownerId, input.assetId)).toBeNull();
      await f.store.history.delete(f.ownerId, {
        requestId: randomUUID(),
        historyIds: [histories[index]!.historyId],
      });
      expect(await f.gc.inspect(f.ownerId, input.assetId)).toBeNull();
      await f.store.recycle.empty(f.ownerId, randomUUID());
      const expected = index === inputs.length - 1 ? [input.key, manifest].sort() : [input.key];
      expect(await f.dry.inspect(f.ownerId, input.assetId)).toMatchObject({
        exactObjectKeys: expected,
      });
      if (index === 0) expect(f.deletion).not.toHaveBeenCalled();
      expect(await f.gc.inspect(f.ownerId, input.assetId)).toMatchObject({
        exactObjectKeys: expected,
      });
      await expect(f.gc.collect(f.ownerId, signal())).resolves.toEqual({
        done: true,
        remaining: 0,
      });
      expect(f.cloud.has(manifest)).toBe(index !== inputs.length - 1);
    }
    expect(f.deletion.mock.calls.map(([key]) => key).sort()).toEqual(
      [...inputs.map(({ key }) => key), manifest].sort(),
    );
    expect(f.cloud).toEqual(new Set([unrelated]));
  },
);

test('GC protects a new canvas upload exactly until adoption or expiry, independent uploads remain live', async () => {
  const f = await gcFixture();
  const store = new AssetStore(f.pool, false, checkUploadCanvas);
  const canvas = await f.canvas();
  for (const target of [canvas.id, 'upload', undefined]) {
    const id = randomUUID(),
      lease = randomUUID();
    const ticket = await store.create(id, f.ownerId, 'native.png', 'image/png', 422, target);
    await store.claim(id, f.ownerId, 'etag', lease);
    await store.commit(id, f.ownerId, lease, ticket.staging_key!);
    expect(await f.gc.inspect(f.ownerId, id)).toBeNull();
    await f.pool.query(
      "UPDATE mio_assets SET created_at=now()-interval '25 hours',expires_at=now() WHERE id=$1",
      [id],
    );
    const candidate = await f.gc.inspect(f.ownerId, id);
    if (target) expect(candidate).toMatchObject({ exactObjectKeys: [ticket.staging_key] });
    else expect(candidate).toBeNull();
  }
});

async function generationInput(kind: 'image' | 'video') {
  const f = await gcFixture();
  await f.pool.query(generationSchemaSQL);
  const store = new AssetStore(f.pool);
  const job = randomUUID(),
    assetId = randomUUID(),
    claim = randomUUID();
  const ticket = await store.create(assetId, f.ownerId, 'source.png', 'image/png', 42, 'upload');
  const key = ticket.staging_key!;
  await store.claim(assetId, f.ownerId, 'etag', claim);
  expect((await store.commit(assetId, f.ownerId, claim, key))?.state).toBe('ready');
  const type = kind + '_input';
  await f.transaction((client) =>
    replaceAssetHolders(client, f.ownerId, [
      { type, id: job, assetIds: [assetId] },
      { type: 'upload_lease', id: 'upload', assetIds: [] },
    ]),
  );
  const settle = () =>
    f.transaction((client) => releaseGenerationInputs(client, f.ownerId, kind, job));
  const pins = async () =>
    (
      await f.pool.query(
        'SELECT awaiting_recovery FROM mio_asset_holders WHERE owner_id=$1 AND asset_id=$2 AND holder_type=$3 AND holder_id=$4',
        [f.ownerId, assetId, type, job],
      )
    ).rows;
  const inspect = () => f.dry.inspect(f.ownerId, assetId);
  const accounting = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  return { ...f, job, assetId, key, settle, pins, inspect, accounting };
}

test.each([
  ['materialization_failed', 2147483646, 2, 'none', true],
  ['materialization_failed', 2147483647, 2, 'none', false],
  ['unknown', 1, 1, 'async', true],
  ['failed', 2, 1, 'command', true],
  ['unknown', 3, 2, 'async', false],
  ['failed', 4, 1, 'expired-command', false],
  ['unknown', 5, 1, 'expired-async', false],
] as const)(
  'matches canvas, GC and settlement for image %s sequence %i attempt %i (%s)',
  async (state, sequence, queryAttempt, window, canRecover) => {
    const f = await generationInput('image');
    const now = Number(
      (await f.pool.query('SELECT floor(extract(epoch FROM statement_timestamp())*1000) AS ms'))
        .rows[0].ms,
    );
    const first = new Date(now + (window.startsWith('expired') ? -60000 : 60000));
    const last = new Date(now + 120000);
    const commandFirst = window.endsWith('command');
    await f.pool.query(
      `INSERT INTO mio_image_jobs(id,owner_id,request_id,input_hash,command,state,active_recovery_seq,upstream_task_id,query_attempt,async_max_queries,async_deadline)
    VALUES($1,$2,$3,'hash',$4,$5,$6,$7,$8,2,$9)`,
      [
        f.job,
        f.ownerId,
        randomUUID(),
        window === 'none' ? {} : { expiresAt: (commandFirst ? first : last).getTime() },
        state,
        sequence,
        window === 'none' ? null : 'original',
        queryAttempt,
        commandFirst ? last : first,
      ],
    );
    await f.pool.query("INSERT INTO mio_image_executions(job_id,phase) VALUES($1,'done')", [f.job]);
    const read = () => readImageRecovery(f.pool, f.ownerId, f.job);
    expect(await read()).toEqual({
      canRecover,
      recoveryUntil: window === 'none' ? null : first,
      checkpoint: { sequence, queryAttempt },
    });
    if (canRecover) expect(await f.inspect()).toBeNull();
    else expect(await f.inspect()).toMatchObject({ exactObjectKeys: [f.key] });
    // Older inputs predate awaiting_recovery. Reconciliation alone cannot opt them in.
    await f.accounting.reconcileOwner(f.ownerId);
    expect(await f.pins()).toEqual([{ awaiting_recovery: null }]);
    await f.settle();
    expect(await f.pins()).toEqual(
      canRecover ? [{ awaiting_recovery: window === 'none' ? null : true }] : [],
    );
    if (canRecover && window !== 'none') {
      await f.pool.query(
        'UPDATE mio_image_jobs SET async_deadline=statement_timestamp() WHERE id=$1',
        [f.job],
      );
      expect((await read()).canRecover).toBe(false);
      await f.accounting.reconcileOwner(f.ownerId);
      expect(await f.pins()).toEqual([]);
      expect(await f.inspect()).toMatchObject({ exactObjectKeys: [f.key] });
    }
  },
);

test('retains the input for an unknown video receipt only within its query budget', async () => {
  const f = await generationInput('video');
  await f.pool.query(
    `INSERT INTO mio_video_jobs(id,owner_id,request_id,input_hash,command,state,error_code)
    VALUES($1,$2,$3,'hash','{}','unknown','VIDEO_SUBMISSION_UNKNOWN')`,
    [f.job, f.ownerId, randomUUID()],
  );
  await f.pool.query(
    `INSERT INTO mio_video_executions(job_id,phase,snapshot,async_max_queries,async_deadline)
    VALUES($1,'done','{}',2,now()+interval '1 hour')`,
    [f.job],
  );
  await f.settle();
  expect(await f.pins()).toEqual([{ awaiting_recovery: true }]);
  expect(await f.inspect()).toBeNull();
  await f.pool.query(
    'UPDATE mio_video_executions SET query_attempt=async_max_queries WHERE job_id=$1',
    [f.job],
  );
  await f.accounting.reconcileOwner(f.ownerId);
  expect(await f.pins()).toEqual([]);
  expect(await f.inspect()).toMatchObject({ exactObjectKeys: [f.key] });
});

test('partial video retains input without history, then hands it to the recovered output history', async () => {
  const f = await generationInput('video');
  const store = new VideoGenerationStore(f.pool);
  const execution = store.executorStore();
  const requestId = randomUUID();
  const command = {
    source: 'workbench',
    request: {
      requestId,
      modelRef: 'onelink:model:' + randomUUID(),
      parameters: { mode: 'first_frame', firstFrame: { assetId: f.assetId }, prompt: 'movie' },
    },
    inputSnapshot: [{ assetId: f.assetId, mediaType: 'image', role: 'first_frame' }],
  };
  await f.pool.query(
    `INSERT INTO mio_video_jobs(id,owner_id,request_id,input_hash,command,state)
    VALUES($1,$2,$3,'hash',$4,'materializing')`,
    [f.job, f.ownerId, requestId, command],
  );
  await f.pool.query(
    `INSERT INTO mio_video_executions(job_id,phase,snapshot,checkpoint)
    VALUES($1,'materializing','{}',$2)`,
    [
      f.job,
      {
        videos: [
          { url: 'https://provider.invalid/1' },
          { errorCode: 'VIDEO_RESULT_INVALID' },
          { url: 'https://provider.invalid/2' },
        ],
        materializationAttempts: 3,
      },
    ],
  );
  const output = (index: number) => ({
    index,
    assetId: randomUUID(),
    key: 'mio/derived/video/' + randomUUID() + '.mp4',
    etag: 'etag',
    sha256: 'a'.repeat(64),
    sizeBytes: 400,
    contentType: 'video/mp4' as const,
    width: 32,
    height: 32,
    durationMs: 4000,
    hasAudio: false,
  });
  const history = async (index: number) =>
    (
      await f.pool.query(
        `SELECT h.id FROM mio_asset_history h JOIN mio_asset_holders i ON i.owner_id=h.owner_id AND i.holder_id=h.id::text
    WHERE h.business_task_id=$1 AND h.output_index=$2 AND i.holder_type='history_input' AND i.asset_id=$3`,
        [f.job, index, f.assetId],
      )
    ).rows[0].id;
  const row = (await execution.claim())!;
  expect(await execution.writeOutput(row, 0, output(0), signal())).toBe('registered');
  expect(await execution.writeOutput(row, 1, 'VIDEO_RESULT_INVALID', signal())).toBe('failed');
  expect(await execution.writeOutput(row, 2, 'VIDEO_MATERIALIZATION_FAILED', signal())).toBe(
    'failed',
  );
  expect(await execution.terminal(row, 'partial', null, null)).toBe(true);
  await f.store.history.delete(f.ownerId, {
    requestId: randomUUID(),
    historyIds: [await history(0)],
  });
  await f.store.recycle.empty(f.ownerId, randomUUID());
  expect(await f.pins()).toEqual([{ awaiting_recovery: null }]);
  expect(await f.inspect()).toBeNull();
  await store.recover(f.ownerId, f.job);
  const retry = (await execution.claim())!;
  expect(await execution.writeOutput(retry, 2, output(2), signal())).toBe('registered');
  expect(await execution.terminal(retry, 'partial', null, null)).toBe(true);
  await expect(store.recover(f.ownerId, f.job)).rejects.toMatchObject({ code: 'RESULT_CONFLICT' });
  expect(await f.pins()).toEqual([]);
  expect(await f.inspect()).toBeNull();
  await f.store.history.delete(f.ownerId, {
    requestId: randomUUID(),
    historyIds: [await history(2)],
  });
  await f.store.recycle.empty(f.ownerId, randomUUID());
  expect(await f.inspect()).toMatchObject({ exactObjectKeys: [f.key] });
});
