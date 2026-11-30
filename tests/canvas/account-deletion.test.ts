import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished } from 'vitest';
import { createAccountDeletionRuntime } from '../../src/account-deletion/runtime.ts';
import { createAssetGc, createMediaAssetGc } from '../../src/assets/gc.ts';
import { createAssetService } from '../../src/assets/service.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { replayAccountDeletion } from '../../src/auth/deletion.ts';
import { reclaimDeletedTranscode } from '../../src/compute/deleted-results.ts';
import { deletionAuthFixture } from '../account-deletion/fixture.ts';
import { libraryFixture } from '../asset-library/fixture.ts';
import { createAccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { releaseDeletedAccountHolds } from '../../src/assets/account-deletion.ts';
import { checkCanvasSchema, migrateCanvasSchema } from '../../src/canvas/schema.ts';
import { canvasTables } from '../../src/canvas/tables.ts';
import { canvasFixture, document, node, serveCanvas } from './fixture.ts';

it('installs additive closure fences and removes owned rows with bounded child-first batches', async () => {
  const f = await canvasFixture();
  const { firstCanvasId } = await f.project();
  const other = await f.project('不要删除', 'bob');
  const path = 'canvases/' + firstCanvasId;
  expect(
    (
      await f.request(path, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: document([node('n', 'text')]),
      })
    ).status,
  ).toBe(200);
  // Setup supplies a history that exceeds a single cleanup pass.
  await f.pool.query(
    `WITH batches AS (
      INSERT INTO mio_canvas_result_batches(id,owner_id,canvas_id,node_id)
        SELECT gen_random_uuid(),$1,$2,'n' FROM generate_series(1,102)
      RETURNING id,owner_id,canvas_id,node_id
    )
    INSERT INTO mio_canvas_results(id,owner_id,canvas_id,node_id,batch_id,output_index,text_body)
      SELECT gen_random_uuid(),owner_id,canvas_id,node_id,id,0,'正文' FROM batches`,
    [f.ownerId, firstCanvasId],
  );
  await migrateCanvasSchema(f.database.url);
  expect(await checkCanvasSchema(f.pool)).toBe(true);
  expect((await f.pool.query('SELECT 1 FROM mio_canvas_results')).rowCount).toBe(102);
  const domain = await createAccountDomainStore(f.database.url, 'canvas-test');
  try {
    await domain.closeAccount(f.ownerId, new Date());
    await expect(
      f.pool.query("UPDATE mio_canvases SET title='closed' WHERE id=$1", [firstCanvasId]),
    ).rejects.toThrow('ACCOUNT_DELETED');
    const closed = await f.request(path + '/nodes/n/results', 'POST', {
      requestId: randomUUID(),
      expectedOutputVersion: 0,
      text: '迟到写入',
    });
    expect(closed.status).toBe(401);
    expect(await releaseDeletedAccountHolds(domain, f.ownerId)).toMatchObject({ done: false });
    expect((await f.pool.query('SELECT 1 FROM mio_canvas_results')).rowCount).toBe(2);
    expect(await releaseDeletedAccountHolds(domain, f.ownerId)).toEqual({
      done: true,
      remaining: 0,
    });
    for (const table of canvasTables)
      expect(
        (await f.pool.query(`SELECT 1 FROM ${table} WHERE owner_id=$1`, [f.ownerId])).rowCount,
      ).toBe(0);
    expect(
      (await f.request('canvases/' + other.firstCanvasId, 'GET', undefined, 'bob')).status,
    ).toBe(200);
  } finally {
    await domain.close();
  }
});

it('fails migration before opening a database when its explicit URL is missing', async () => {
  await expect(migrateCanvasSchema(undefined)).rejects.toThrow('MIO_ASSETS_DATABASE_URL');
  await expect(migrateCanvasSchema('')).rejects.toThrow('MIO_ASSETS_DATABASE_URL');
});

it('backfills active slot order while an older closed owner has pending rows', async () => {
  const f = await canvasFixture();
  const { firstCanvasId } = await f.project();
  const other = await f.project('active', 'bob');
  const retiredMedia = await f.asset();
  const otherMedia = await f.asset(f.otherId);
  for (const [canvasId, assetId, cookie] of [
    [firstCanvasId, retiredMedia, 'alice'],
    [other.firstCanvasId, otherMedia, 'bob'],
  ] as const) {
    const wrote = await f.request(
      'canvases/' + canvasId,
      'PATCH',
      {
        requestId: randomUUID(),
        baseRevision: 0,
        document: document([node('n', 'image', { assetId })]),
      },
      cookie,
    );
    expect(wrote.status).toBe(200);
  }
  await f.pool.query('ALTER TABLE mio_canvas_inputs DROP COLUMN position_order');
  const domain = await createAccountDomainStore(f.database.url, 'canvas-upgrade');
  try {
    await domain.closeAccount(f.ownerId, new Date());
    await migrateCanvasSchema(f.database.url);
    const orders = (await f.pool.query('SELECT asset_id,position_order FROM mio_canvas_inputs'))
      .rows;
    expect(orders).toEqual(
      expect.arrayContaining([
        { asset_id: retiredMedia, position_order: -1 },
        { asset_id: otherMedia, position_order: 0 },
      ]),
    );
    expect(await releaseDeletedAccountHolds(domain, f.ownerId)).toEqual({
      done: true,
      remaining: 0,
    });
  } finally {
    await domain.close();
  }
});

it('settles author deletion while each saved recipient grant retains its exact ready original', async () => {
  const f = await libraryFixture();
  const auth = await deletionAuthFixture();
  onTestFinished(() => auth.close());
  const [alice, bob] = await Promise.all([auth.register(), auth.register()]);
  const keys = new Set<string>();
  const archives = new Set<string>();
  const deleted: string[] = [];
  let afterAbsence: ((key: string) => Promise<void>) | undefined;
  const objects = {
    ...f.objects,
    hasPendingWrites: () => false,
    archiveAccountDeletion: async (value: { userId: string }) => {
      archives.add(value.userId);
    },
    head: async (key: string) => {
      if (!keys.has(key)) {
        await afterAbsence?.(key);
        throw Object.assign(new Error('not found'), { statusCode: 404 });
      }
      return { etag: 'test', size: 42 };
    },
    delete: async (key: string) => {
      deleted.push(key);
      keys.delete(key);
    },
    originalUrl: (key: string, type: string) => {
      if (!keys.has(key)) throw new Error('attempted to sign a missing object');
      return f.objects.originalUrl!(key, type);
    },
  };
  const canvas = await serveCanvas(f.database.url, alice, bob.userId, false, { ...f, objects });
  const assetStore = new AssetStore(new Pool({ connectionString: f.database.url }));
  const assets = createAssetService(assetStore, objects);
  onTestFinished(() => assets.close());
  const domain = await createAccountDomainStore(f.database.url, 'canvas-shared-closure-test');
  onTestFinished(() => domain.close());
  const runtime = await createAccountDeletionRuntime({
    auth: auth.auth,
    authDatabaseURL: auth.database.url,
    media: {
      databaseURL: f.database.url,
      objects,
      deleteEnabled: true,
      cleanStaging: () => assets.cleanup(),
      drainAssets: (owner) => assets.drainAccount(owner),
      drainGenerations: async () => {},
    },
  });
  onTestFinished(() => runtime.close());
  const gc = createMediaAssetGc(domain, objects, [], true);
  const [output, direct, privateAsset] = await Promise.all([
    f.asset(alice.userId, 'video/mp4'),
    f.asset(alice.userId),
    f.asset(alice.userId),
  ]);
  // Historical generated media can have a formal key with no staging locator or cleanup receipt.
  await f.pool.query('ALTER TABLE mio_assets ALTER COLUMN staging_key DROP NOT NULL');
  await f.pool.query('UPDATE mio_assets SET staging_key=NULL WHERE id=ANY($1::uuid[])', [
    [output, privateAsset],
  ]);
  const attempt = {
    id: randomUUID(),
    owner_id: alice.userId,
    attempt_id: randomUUID(),
    command_id: randomUUID(),
    operation: null,
  };
  const outputKey = `mio/derived/${attempt.id}/${attempt.attempt_id}/result.mp4`;
  await f.pool.query('UPDATE mio_assets SET raw_key=$2 WHERE id=$1', [output, outputKey]);
  await f.history({
    ownerId: alice.userId,
    assetId: output,
    producerKind: 'video',
    mediaType: 'video',
  });
  const parts = (
    await f.pool.query<{ id: string; raw_key: string; staging_key: string | null }>(
      'SELECT id,raw_key,staging_key FROM mio_assets WHERE owner_id=$1',
      [alice.userId],
    )
  ).rows;
  const raw = new Map(parts.map((row) => [row.id, row.raw_key]));
  for (const row of parts) {
    keys.add(row.raw_key);
    if (row.staging_key !== null) keys.add(row.staging_key);
  }
  const { firstCanvasId } = await canvas.project();
  const source = 'canvases/' + firstCanvasId;
  expect(
    (
      await canvas.request(source, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: document([node('out', 'video'), node('direct', 'image', { assetId: direct })]),
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await canvas.request(source + '/nodes/out/results', 'POST', {
        requestId: randomUUID(),
        expectedOutputVersion: 0,
        assetId: output,
      })
    ).status,
  ).toBe(201);
  const { token } = await (
    await canvas.request(source + '/share', 'PUT', {
      requestId: randomUUID(),
      enabled: true,
    })
  ).json();
  const share = 'canvas-shares/' + token;
  const receive = (path: string, method = 'GET', body?: unknown) =>
    canvas.request(path, method, body, 'bob');
  const operate = async (path: string) => {
    const queued = await receive(path, 'POST', { requestId: randomUUID() });
    expect(queued.status).toBe(202);
    const { operationId } = await queued.json();
    const read = async () => (await receive('canvas-operations/' + operationId)).json();
    await expect.poll(read).toMatchObject({ status: 'succeeded' });
    return (await read()).result.canvasId as string;
  };
  const imported = await operate(share + '/imports');
  const resolve = async (canvasId: string, assetIds: string[]) => {
    const response = await receive('assets/resolve', 'POST', { canvasId, assetIds });
    expect(response.status).toBe(200);
    return (await response.json()).assets;
  };
  const deletedAccount = async (owner: string) => {
    // Restore the account's T0 from its tombstone so the real PUT grace interval is already elapsed.
    const finalizedAt = new Date(Date.now() - 6 * 60_000);
    await replayAccountDeletion(
      auth.pool,
      { userId: owner, finalizedAt: finalizedAt.toISOString() },
      ['auth', 'archive', 'assets', 'materials'],
    );
    runtime.wake(owner, finalizedAt);
    const completion = async () => {
      await runtime.round();
      return (
        await auth.pool.query<{ completed_at: Date | null }>(
          'SELECT completed_at FROM mio_account_cleanup_jobs WHERE user_id=$1',
          [owner],
        )
      ).rows[0]!.completed_at;
    };
    await expect.poll(completion).toBeInstanceOf(Date);
    expect((await completion())!.getTime() - finalizedAt.getTime()).toBeLessThan(24 * 60 * 60_000);
    expect(archives.has(owner)).toBe(true);
  };

  await deletedAccount(alice.userId);
  expect(await auth.auth.identity(new Headers({ cookie: alice.cookie }))).toBeNull();
  expect((await canvas.request(share, 'GET', undefined, 'visitor', '')).status).toBe(404);
  expect(keys).toEqual(new Set([raw.get(output), raw.get(direct)]));
  expect(deleted.toSorted()).toEqual(
    [
      ...parts.flatMap(({ staging_key }) => (staging_key === null ? [] : [staging_key])),
      raw.get(privateAsset),
    ].sort(),
  );
  for (const table of [
    ...canvasTables,
    'mio_asset_holders',
    'mio_storage_usage',
    'mio_storage_objects',
  ])
    expect(
      (await f.pool.query(`SELECT 1 FROM ${table} WHERE owner_id=$1`, [alice.userId])).rowCount,
    ).toBe(0);
  expect(
    (
      await f.pool.query(
        'SELECT filename, source_etag, staging_key=raw_key AS staging_scrubbed FROM mio_assets WHERE owner_id=$1',
        [alice.userId],
      )
    ).rows,
  ).toEqual(
    Array.from({ length: 2 }, () => ({
      filename: 'media',
      source_etag: null,
      staging_scrubbed: true,
    })),
  );
  expect(await assetStore.expiredStaging()).toEqual([]);
  expect(await resolve(imported, [output, direct, privateAsset])).toMatchObject([
    { assetId: output, available: true, originalUrl: expect.stringContaining(raw.get(output)!) },
    { assetId: direct, available: true, originalUrl: expect.stringContaining(raw.get(direct)!) },
    { assetId: privateAsset, available: false },
  ]);

  const copied = await operate('canvases/' + imported + '/copies');
  expect(await resolve(copied, [output, direct])).toMatchObject([
    { assetId: output, available: true },
    { assetId: direct, available: true },
  ]);
  const save = (id: string, baseRevision: number, records: Parameters<typeof document>[0]) =>
    receive('canvases/' + id, 'PATCH', {
      requestId: randomUUID(),
      baseRevision,
      document: document(records),
    });
  expect((await save(imported, 0, [node('item-1', 'video')])).status).toBe(200);
  expect((await save(copied, 0, [node('item-2', 'image', { assetId: direct })])).status).toBe(200);
  const archived = await receive('canvases/' + imported, 'DELETE', { requestId: randomUUID() });
  expect(archived.status).toBe(200);
  expect(await resolve(imported, [output])).toMatchObject([{ assetId: output, available: true }]);
  expect(await gc.inspect(alice.userId, output)).toBeNull();
  expect(await gc.inspect(alice.userId, direct)).toBeNull();

  expect((await save(copied, 1, [node('item-2', 'image')])).status).toBe(200);
  expect(await gc.inspect(alice.userId, direct)).toMatchObject({
    exactObjectKeys: [raw.get(direct)],
  });
  expect(await gc.collect(alice.userId, AbortSignal.timeout(5000))).toEqual({
    done: true,
    remaining: 0,
  });
  expect(keys).toEqual(new Set([raw.get(output)]));
  expect(await resolve(imported, [output])).toMatchObject([{ assetId: output, available: true }]);

  await deletedAccount(bob.userId);
  await runtime.close();
  expect(await gc.inspect(alice.userId, output)).toMatchObject({
    exactObjectKeys: [raw.get(output)],
  });
  const cleanup = createAssetGc(domain, objects, true);
  const replay = () => {
    keys.add(outputKey);
    return reclaimDeletedTranscode(
      attempt,
      {
        version: 1,
        type: 'transcode.result',
        state: 'succeeded',
        messageId: randomUUID(),
        jobId: attempt.id,
        attemptId: attempt.attempt_id,
        attempt: 1,
        commandId: attempt.command_id,
        output: { key: outputKey, sizeBytes: 42, etag: 'test', sha256: 'a'.repeat(64) },
      },
      cleanup,
    );
  };
  // The first HEAD has determined absence, but the lease has not committed its result.
  afterAbsence = async (key) => {
    if (key !== outputKey) return;
    afterAbsence = undefined;
    await replay();
  };
  expect(await gc.collect(alice.userId, AbortSignal.timeout(5000))).toEqual({
    done: true,
    remaining: 0,
  });
  expect(keys).toEqual(new Set([outputKey]));
  expect(
    (
      await f.pool.query(
        'SELECT state,media_asset_id FROM mio_asset_gc_objects WHERE object_key=$1',
        [outputKey],
      )
    ).rows,
  ).toEqual([{ state: 'pending', media_asset_id: null }]);
  await expect(cleanup.collect(alice.userId, AbortSignal.timeout(5000))).resolves.toEqual({
    done: true,
    remaining: 0,
  });
  expect(keys.size).toBe(0);

  // A second verified replay after settlement may also write the same key again.
  await replay();
  await expect(cleanup.collect(alice.userId, AbortSignal.timeout(5000))).resolves.toEqual({
    done: true,
    remaining: 0,
  });
  expect(keys.size).toBe(0);
  expect(deleted.filter((key) => key === outputKey)).toHaveLength(3);
  expect(
    (await f.pool.query('SELECT id FROM mio_assets WHERE owner_id=$1', [alice.userId])).rowCount,
  ).toBe(0);
}, 15000);
