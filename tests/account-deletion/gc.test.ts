import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { authDatabase } from '../support/auth-database.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { createAssetGc } from '../../src/assets/gc.ts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import {
  collectDeletedAccountAssets,
  deleteAssetAccountRows,
  releaseDeletedAccountHolds,
} from '../../src/assets/account-deletion.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { createAssetService } from '../../src/assets/service.ts';

async function fixture() {
  const database = await authDatabase(),
    pool = new Pool({ connectionString: database.url, max: 2 });
  await pool.query(assetSchemaSQL);
  const store = new AccountDomainStore(pool),
    keys = new Set<string>();
  let blocked = false;
  const objects: AssetObjectStore = {
    uploadUrl: () => '',
    downloadUrl: () => '',
    copy: async () => {},
    hasPendingWrites: () => blocked,
    head: async (key) => {
      if (!keys.has(key)) throw Object.assign(new Error('missing'), { statusCode: 404 });
      return { etag: 'e', size: 1 };
    },
    delete: vi.fn(async (key) => {
      keys.delete(key);
    }),
  };
  return {
    database,
    pool,
    store,
    keys,
    objects,
    setBlocked: (value: boolean) => {
      blocked = value;
    },
    async close() {
      await store.close();
      await database.close();
    },
  };
}

it('extends only live private scratch keys in transactions of at most 500 without shortening protection', async () => {
  const f = await fixture();
  try {
    const owner = randomUUID();
    const assets = new AssetStore(f.pool);
    const key = () => 'mio/raw/' + randomUUID() + '/' + randomUUID();
    const keys = Array.from({ length: 501 }, key);
    const bound = key();
    await f.pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
       VALUES($1,$2,'bound.mp3','audio/mpeg',1,$3,$3,'ready',now())`,
      [randomUUID(), owner, bound],
    );
    await f.pool.query(
      `INSERT INTO mio_asset_gc_objects(object_key,owner_id,state,next_attempt_at)
         SELECT k,$1,'pending',clock_timestamp() FROM unnest($2::text[]) k`,
      [owner, [...keys, bound]],
    );
    const {
      rows: [long],
    } = await f.pool.query(
      "UPDATE mio_asset_gc_objects SET next_attempt_at=clock_timestamp()+interval '2 hours' WHERE object_key=$1 RETURNING next_attempt_at",
      [keys[0]],
    );
    const extend = (batch: string[]) => assets.extendTemporaryObjects(owner, batch, 1_800_000);
    await extend(keys);
    expect(
      (
        await f.pool.query(
          `SELECT count(*)::integer AS batch, bool_and(next_attempt_at > clock_timestamp()+interval '34 minutes 55 seconds') AS protected
       FROM mio_asset_gc_objects WHERE object_key=ANY($1::text[]) GROUP BY xmin ORDER BY batch`,
          [keys],
        )
      ).rows,
    ).toEqual([
      { batch: 1, protected: true },
      { batch: 500, protected: true },
    ]);
    expect(
      (
        await f.pool.query('SELECT next_attempt_at FROM mio_asset_gc_objects WHERE object_key=$1', [
          keys[0],
        ])
      ).rows[0],
    ).toEqual(long);

    const [live, deleting, deleted, attached, foreign, requested] = keys.slice(1, 7) as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    await f.pool.query("UPDATE mio_asset_gc_objects SET state='deleting' WHERE object_key=$1", [
      deleting,
    ]);
    await f.pool.query("UPDATE mio_asset_gc_objects SET state='deleted' WHERE object_key=$1", [
      deleted,
    ]);
    await f.pool.query('UPDATE mio_asset_gc_objects SET media_asset_id=$2 WHERE object_key=$1', [
      attached,
      randomUUID(),
    ]);
    await f.pool.query('UPDATE mio_asset_gc_objects SET owner_id=$2 WHERE object_key=$1', [
      foreign,
      randomUUID(),
    ]);
    await createAssetGc(f.store, f.objects, true).enqueue(owner, [requested]);
    await f.pool.query(
      'UPDATE mio_asset_gc_objects SET next_attempt_at=now() WHERE object_key=$1',
      [live],
    );
    for (const unavailable of [key(), deleting, deleted, attached, foreign, requested, bound])
      await expect(extend([live, unavailable])).rejects.toThrow('ASSET_GC_CLOSED');
    // A one-row shortfall rolls back the otherwise eligible object in the same batch.
    expect(
      (
        await f.pool.query(
          'SELECT next_attempt_at<=clock_timestamp() AS due FROM mio_asset_gc_objects WHERE object_key=$1',
          [live],
        )
      ).rows,
    ).toEqual([{ due: true }]);
    await f.store.closeAccount(owner, new Date());
    await expect(extend([live])).rejects.toThrow('ACCOUNT_DELETED');
  } finally {
    await f.close();
  }
});

it('retains a live independent owner, deletes only closed zero-ref exact keys, and reclaims a late re-upload without publishing', async () => {
  const f = await fixture();
  try {
    const old = 'closed',
      other = 'new',
      id = randomUUID(),
      raw = `mio/raw/${id}/${randomUUID()}`;
    f.keys.add(raw);
    await f.pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at,staging_deleted_at)
      VALUES($1,$2,'private','image/png',1,$3,$3,'ready',now(),now())`,
      [id, other, raw],
    );
    await f.store.closeAccount(old, new Date());
    const gc = createAssetGc(f.store, f.objects, true);
    await gc.enqueue(old, [raw]);
    expect((await gc.collect(old, AbortSignal.timeout(5000))).done).toBe(true);
    expect(f.keys.has(raw)).toBe(true);
    expect(
      (await f.pool.query('SELECT retained_refs FROM mio_asset_gc_requests')).rows[0].retained_refs,
    ).toBeGreaterThan(0);
    await f.store.closeAccount(other, new Date());
    await releaseDeletedAccountHolds(f.store, other);
    await gc.enqueue(other, [raw]);
    f.setBlocked(true);
    expect((await gc.collect(other, AbortSignal.timeout(5000))).done).toBe(false);
    expect(f.keys.has(raw)).toBe(true);
    f.setBlocked(false);
    await f.pool.query('UPDATE mio_asset_gc_objects SET next_attempt_at=now()');
    expect((await gc.collect(other, AbortSignal.timeout(5000))).done).toBe(true);
    expect(f.keys.has(raw)).toBe(false);
    f.keys.add(raw);
    await gc.enqueue(other, [raw]);
    expect((await gc.collect(other, AbortSignal.timeout(5000))).done).toBe(true);
    expect(f.keys.has(raw)).toBe(false);
    await expect(
      f.pool.query(
        `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
      VALUES($1,$2,'avatar','late')`,
        [other, id],
      ),
    ).rejects.toThrow('ACCOUNT_DELETED');
  } finally {
    await f.close();
  }
});

it('erases the WebP, interrupted reservation and both video profiles before deleting their owner rows', async () => {
  const f = await fixture();
  try {
    await f.pool.query(computeSchemaSQL);
    const owner = 'old';
    const image = randomUUID(),
      video = randomUUID();
    const thumbnail = `mio/thumbnails/${image}.webp`;
    const interrupted = `mio/thumbnails/${randomUUID()}.webp`;
    for (const [id, type] of [
      [image, 'image/png'],
      [video, 'video/mp4'],
    ] as const) {
      const raw = `mio/raw/${id}/${randomUUID()}`;
      f.keys.add(raw);
      await f.pool.query(
        `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at,staging_deleted_at)
          VALUES($1,$2,'source',$3,1,$4,$4,'ready',now(),now())`,
        [id, owner, type, raw],
      );
    }
    f.keys.add(thumbnail);
    f.keys.add(interrupted);
    await f.pool.query(
      `INSERT INTO mio_asset_thumbnails(asset_id,owner_id,thumbnail_key,content_type,size_bytes,width,height)
        VALUES($1,$2,$3,'image/webp',1,240,480)`,
      [image, owner, thumbnail],
    );
    await f.pool.query(
      `INSERT INTO mio_asset_gc_objects(object_key,owner_id,state)
        VALUES($1,$2,'held'),($3,$2,'pending')`,
      [thumbnail, owner, interrupted],
    );
    for (const profile of ['ordinary', 'poster']) {
      const job = randomUUID();
      await f.pool.query(
        `INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile,job_id)
          VALUES($1,$2,$3,$4)`,
        [video, owner, profile, job],
      );
      const key = `mio/media/${job}/${randomUUID()}/poster.jpg`;
      f.keys.add(key);
      await f.pool.query(
        `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,raw_key,state,asset_kind,storage_class,expires_at,staging_deleted_at)
          VALUES($1,$2,'poster.jpg','image/jpeg',1,$3,'ready','derived','internal',now(),now())`,
        [randomUUID(), owner, key],
      );
    }
    const gc = createAssetGc(f.store, f.objects, true);
    const finalized = new Date(Date.now() - 301000);
    await f.store.closeAccount('other', finalized);
    await expect(gc.enqueue('other', [thumbnail])).rejects.toThrow('ASSET_GC_KEY_INVALID');
    await expect(gc.enqueue(owner, [thumbnail])).rejects.toThrow('ASSET_GC_KEY_INVALID');
    await f.store.closeAccount(owner, finalized);
    await releaseDeletedAccountHolds(f.store, owner);
    const collect = () =>
      collectDeletedAccountAssets(
        f.store,
        gc,
        owner,
        finalized,
        AbortSignal.timeout(5000),
        async () => {},
        async () => {},
      );
    f.setBlocked(true);
    expect((await collect()).done).toBe(false);
    expect((await f.pool.query('SELECT * FROM mio_asset_thumbnails')).rowCount).toBe(1);
    const keys = [...f.keys].sort();
    f.setBlocked(false);
    await f.pool.query('UPDATE mio_asset_gc_objects SET next_attempt_at=now()');
    expect(await collect()).toEqual({ done: true, remaining: 0 });
    expect(f.keys.size).toBe(0);
    expect(
      (await f.pool.query("SELECT object_key FROM mio_asset_gc_objects WHERE state='deleted'")).rows
        .map((row) => row.object_key)
        .sort(),
    ).toEqual(keys);
    expect(await deleteAssetAccountRows(f.store, owner)).toEqual({ done: true, remaining: 0 });
    expect(
      (
        await f.pool
          .query(`SELECT id FROM mio_assets UNION ALL SELECT asset_id FROM mio_asset_thumbnails
      UNION ALL SELECT asset_id FROM mio_asset_derivative_intents`)
      ).rowCount,
    ).toBe(0);
  } finally {
    await f.close();
  }
});

it('keeps failed delete locators, rejects stale leases, and requires enabled shared GC and actual physical absence', async () => {
  const f = await fixture();
  try {
    await f.store.closeAccount('old', new Date());
    const raw = `mio/raw/${randomUUID()}/${randomUUID()}`;
    f.keys.add(raw);
    const dry = createAssetGc(f.store, f.objects, false);
    await dry.enqueue('old', [raw]);
    await expect(dry.collect('old', AbortSignal.timeout(5000))).rejects.toThrow(
      'ASSET_GC_NOT_READY',
    );
    const objects = {
      ...f.objects,
      delete: vi.fn(async () => {
        throw new Error('private-key-do-not-log');
      }),
    };
    const gc = createAssetGc(f.store, objects, true);
    await expect(gc.collect('old', AbortSignal.timeout(5000))).rejects.toThrow();
    const row = (await f.pool.query('SELECT * FROM mio_asset_gc_objects')).rows[0];
    expect(row.object_key).toBe(raw);
    expect(row.error_code).toBe('ASSET_GC_DELETE_FAILED');
    expect(row.state).toBe('pending');
    expect(row.deleted_at).toBeNull();
    await f.pool.query('UPDATE mio_asset_gc_objects SET next_attempt_at=now()');
    const blocked = { ...f.objects, delete: async () => {} };
    await expect(
      createAssetGc(f.store, blocked, true).collect('old', AbortSignal.timeout(5000)),
    ).rejects.toThrow('ASSET_GC_DELETE_UNCONFIRMED');
  } finally {
    await f.close();
  }
});

it('accelerates pending direct uploads and legacy staging through the existing cleaner and revisits writes from an unexpired five-minute PUT', async () => {
  const f = await fixture();
  let service: ReturnType<typeof createAssetService> | undefined;
  try {
    const id = randomUUID(),
      legacyId = randomUUID(),
      legacyStaging = 'mio/staging/' + legacyId,
      owner = 'old';
    const assets = new AssetStore(new Pool({ connectionString: f.database.url }));
    const direct = await assets.create(id, owner, 'upload.png', 'image/png', 1);
    const directKey = direct.staging_key!;
    expect(directKey).toMatch(new RegExp(`^mio/raw/${id}/[0-9a-f-]{36}$`));
    f.keys.add(directKey);
    await f.pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,state,expires_at)
      VALUES($1,$2,'legacy.png','image/png',1,$3,'pending',now()+interval '24 hours')`,
      [legacyId, owner, legacyStaging],
    );
    f.keys.add(legacyStaging);
    const videoKey = `mio/staging/video/${randomUUID()}/0/${randomUUID()}.media`,
      videoAsset = randomUUID();
    await f.pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,state,expires_at)
      VALUES($1,$2,'deleted-upload','application/octet-stream',1,$3,'expired',now()-interval '1 day')`,
      [videoAsset, owner, videoKey],
    );
    f.keys.add(videoKey);
    const finalizedAt = new Date();
    await f.store.closeAccount(owner, finalizedAt);
    service = createAssetService(assets, f.objects);
    const gc = createAssetGc(f.store, f.objects, true);
    expect(
      (
        await collectDeletedAccountAssets(
          f.store,
          gc,
          owner,
          finalizedAt,
          AbortSignal.timeout(5000),
          () => service!.cleanup(),
          async () => {},
        )
      ).done,
    ).toBe(false);
    await service.cleanup();
    expect(f.keys.has(directKey)).toBe(false);
    expect(f.keys.has(legacyStaging)).toBe(false);
    expect(f.keys.has(videoKey)).toBe(false);
    f.keys.add(directKey);
    f.keys.add(legacyStaging);
    f.keys.add(videoKey);
    const past = new Date(Date.now() - 301000);
    await f.pool.query('UPDATE mio_assets SET staging_deleted_at=$2 WHERE owner_id=$1', [
      owner,
      new Date(past.getTime() + 1000),
    ]);
    await collectDeletedAccountAssets(
      f.store,
      gc,
      owner,
      past,
      AbortSignal.timeout(5000),
      () => service!.cleanup(),
      async () => {},
    );
    await collectDeletedAccountAssets(
      f.store,
      gc,
      owner,
      past,
      AbortSignal.timeout(5000),
      () => service!.cleanup(),
      async () => {},
    );
    expect(f.keys.has(directKey)).toBe(false);
    expect(f.keys.has(legacyStaging)).toBe(false);
    expect(f.keys.has(videoKey)).toBe(false);
    expect(
      (
        await f.pool.query('SELECT staging_deleted_at FROM mio_assets WHERE id=$1', [id])
      ).rows[0].staging_deleted_at.getTime(),
    ).toBeGreaterThan(past.getTime() + 300000);
  } finally {
    await service?.close();
    await f.close();
  }
});
