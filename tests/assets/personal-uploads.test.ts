import { createHash, randomUUID } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { Pool } from 'pg';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { createAssetService } from '../../src/assets/service.ts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import {
  personalLibrarySchemaSQL,
  checkPersonalLibrarySchema,
} from '../../src/asset-library/personal-schema.ts';
import { PersonalFolders } from '../../src/asset-library/personal-folders.ts';
import { createPersonalUploads } from '../../src/asset-library/personal-uploads.ts';
import { MAX_PERSONAL_UPLOAD_BYTES } from '../../src/asset-library/personal-upload-files.ts';
import { authDatabase } from '../support/auth-database.ts';

function mp4(size = 32) {
  const bytes = Buffer.alloc(size);
  bytes.writeUInt32BE(16, 0);
  bytes.write('ftyp', 4);
  bytes.write('isom', 8);
  return bytes;
}
async function fixture() {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.url });
  await pool.query(assetSchemaSQL);
  await pool.query(assetLibrarySchemaSQL);
  await pool.query(personalLibrarySchemaSQL);
  const bytes = new Map<string, Buffer>();
  const etag = (value: Buffer) => 'opaque-' + createHash('sha256').update(value).digest('hex');
  const objects: AssetObjectStore = {
    uploadUrl: vi.fn((key, _size, acl) => {
      expect(acl).toBe('private');
      return `https://cos.invalid/${key}`;
    }),
    downloadUrl: (key) => `https://cos.invalid/${key}`,
    head: vi.fn(async (key) => {
      const data = bytes.get(key);
      if (!data) throw { statusCode: 404 };
      return { size: data.length, etag: etag(data), sha256: 'f'.repeat(64) };
    }),
    readMedia: vi.fn(async (key, expected, size, signal) => {
      signal.throwIfAborted();
      const data = bytes.get(key);
      if (!data || etag(data) !== expected) throw { statusCode: 412 };
      expect(data.length).toBe(size);
      return data;
    }),
    copy: vi.fn(async (source, target, expected, acl) => {
      expect(acl).toBe('private');
      const data = bytes.get(source);
      if (!data || etag(data) !== expected) throw { statusCode: 412 };
      bytes.set(target, Buffer.from(data));
    }),
    delete: vi.fn(async (key) => {
      bytes.delete(key);
    }),
  };
  const uploads = await createPersonalUploads(db.url, objects, true);
  const folders = new PersonalFolders(pool, 'secret');
  const ticket = async (
    name = 'file.mp4',
    data: Buffer = mp4(),
    folderId: string | null = null,
  ) => {
    const response = await uploads.create('owner', randomUUID(), folderId, [
      { filename: name, size: data.length },
    ]);
    const item = response.items[0]!;
    if (!('uploadId' in item)) throw new Error(item.error.code);
    bytes.set(`mio/staging/${item.assetId}`, data);
    return item;
  };
  return {
    db,
    pool,
    objects,
    bytes,
    uploads,
    folders,
    ticket,
    async close() {
      await uploads.close();
      await pool.end();
      await db.close();
    },
  };
}
it('cleans only staging after the original expiry and never recycles or deletes completed media', async () => {
  const f = await fixture();
  const core = new AssetStore(new Pool({ connectionString: f.db.url }));
  const service = createAssetService(core, f.objects);
  try {
    const cancelled = await f.ticket();
    await f.uploads.cancel('owner', cancelled.uploadId);
    const ready = await f.ticket();
    await f.uploads.complete('owner', ready.uploadId);
    const integrity = (
      await f.pool.query('SELECT * FROM mio_library_asset_integrity WHERE asset_id=$1', [
        ready.assetId,
      ])
    ).rows[0];
    expect(integrity).toMatchObject({
      owner_id: 'owner',
      content_type: 'video/mp4',
      size_bytes: String(mp4().length),
      sha256: createHash('sha256').update(mp4()).digest('hex'),
    });
    expect(integrity.object_key).toBe(
      (await f.pool.query('SELECT raw_key FROM mio_assets WHERE id=$1', [ready.assetId])).rows[0]
        .raw_key,
    );
    await f.uploads.complete('owner', ready.uploadId);
    expect(
      (
        await f.pool.query('SELECT * FROM mio_library_asset_integrity WHERE asset_id=$1', [
          ready.assetId,
        ])
      ).rows,
    ).toEqual([integrity]);
    await service.clean();
    expect(f.bytes.has(`mio/staging/${cancelled.assetId}`)).toBe(true);
    const raw = (await f.pool.query('SELECT raw_key FROM mio_assets WHERE id=$1', [ready.assetId]))
      .rows[0].raw_key;
    await f.pool.query(`UPDATE mio_assets SET expires_at=now()-interval '1 second'`);
    await service.clean();
    expect(f.bytes.has(`mio/staging/${cancelled.assetId}`)).toBe(false);
    expect(f.bytes.has(`mio/staging/${ready.assetId}`)).toBe(false);
    expect(f.bytes.has(raw)).toBe(true);
    expect((await f.pool.query('SELECT id FROM mio_library_recycle_batches')).rowCount).toBe(0);
    expect(await counts(f.pool)).toEqual({ items: 1, refs: 2, history: 0, derivatives: 1 });
  } finally {
    await service.close();
    await f.close();
  }
});

it('drains shutdown without publishing a late uncancellable object copy', async () => {
  const f = await fixture();
  let release = () => {};
  try {
    const ticket = await f.ticket();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const late = Promise.withResolvers<void>();
    release = () => gate.resolve();
    const copy = f.objects.copy;
    f.objects.copy = async (...args) => {
      entered.resolve();
      await gate.promise;
      await copy(...args);
      late.resolve();
    };
    const completing = f.uploads.complete('owner', ticket.uploadId);
    const rejected = expect(completing).rejects.toMatchObject({
      code: 'PERSONAL_UPLOAD_UNAVAILABLE',
    });
    await entered.promise;
    await f.uploads.close();
    await rejected;
    release();
    await late.promise;
    expect(await counts(f.pool)).toEqual({ items: 0, refs: 0, history: 0, derivatives: 0 });
    expect(
      (await f.pool.query('SELECT state FROM mio_assets WHERE id=$1', [ticket.assetId])).rows[0]
        .state,
    ).toBe('pending');
  } finally {
    release();
    await f.close();
  }
});

async function counts(pool: Pool) {
  return (
    await pool.query(`SELECT (SELECT count(*)::int FROM mio_personal_items) AS items,
    (SELECT count(*)::int FROM mio_library_references) AS refs,
    (SELECT count(*)::int FROM mio_library_history) AS history,
    (SELECT count(*)::int FROM mio_asset_derivative_intents) AS derivatives`)
  ).rows[0];
}

it('preflights each file, bounds batches, creates idempotent private tickets and preserves ordinary upload limits', async () => {
  const f = await fixture();
  try {
    const request = randomUUID();
    const files = [
      { filename: 'valid.MP4', size: 32, contentType: '' },
      { filename: 'no.webp', size: 12 },
      { filename: 'a/b.png', size: 12 },
      { filename: 'zero.mp3', size: 0 },
      { filename: 'large.mp4', size: MAX_PERSONAL_UPLOAD_BYTES + 1 },
      { filename: 'wrong.png', contentType: 'video/mp4', size: 2 },
    ];
    const results = await Promise.all(
      Array.from({ length: 4 }, () => f.uploads.create('owner', request, null, files)),
    );
    for (const result of results) expect(result).toEqual(results[0]);
    expect(results[0]!.items.slice(1)).toEqual([
      { index: 1, error: { code: 'UPLOAD_TYPE_INVALID' } },
      { index: 2, error: { code: 'UPLOAD_NAME_INVALID' } },
      { index: 3, error: { code: 'UPLOAD_SIZE_INVALID' } },
      { index: 4, error: { code: 'UPLOAD_SIZE_INVALID' } },
      { index: 5, error: { code: 'UPLOAD_TYPE_INVALID' } },
    ]);
    expect(
      (await f.pool.query('SELECT count(*)::int AS count FROM mio_assets')).rows[0].count,
    ).toBe(1);
    expect(await counts(f.pool)).toEqual({ items: 0, refs: 0, history: 0, derivatives: 0 });
    await expect(f.uploads.create('owner', request, null, files.slice(0, 1))).rejects.toMatchObject(
      { code: 'REQUEST_CONFLICT' },
    );
    for (const filename of ['mp4', 'x.constructor', 'x.__proto__', 'x.toString'])
      expect(
        (await f.uploads.create('owner', randomUUID(), null, [{ filename, size: 32 }])).items,
      ).toEqual([{ index: 0, error: { code: 'UPLOAD_TYPE_INVALID' } }]);
    const optionalId = randomUUID();
    await f.uploads.create('owner', optionalId, null, [{ filename: 'optional.mp4', size: 32 }]);
    await expect(
      f.uploads.create('owner', optionalId, null, [
        { filename: 'optional.mp4', size: 32, contentType: null },
      ]),
    ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    for (const batch of [[], Array.from({ length: 51 }, () => files[0])])
      await expect(f.uploads.create('owner', randomUUID(), null, batch)).rejects.toMatchObject({
        code: 'BODY_INVALID',
      });
    const fifty = await f.uploads.create(
      'owner',
      randomUUID(),
      null,
      Array.from({ length: 50 }, () => files[0]),
    );
    expect(fifty.items).toHaveLength(50);
    expect(new Set(fifty.items.map((item) => 'assetId' in item && item.assetId)).size).toBe(50);
    const core = new AssetStore(f.pool);
    const generic = await core.create(
      randomUUID(),
      'owner',
      'large.mp4',
      'video/mp4',
      1024 * 1024 * 1024,
    );
    expect(Number(generic.size_bytes)).toBe(1024 * 1024 * 1024);
    const protectedId = (results[0]!.items[0]! as { assetId: string }).assetId;
    expect((await core.owned(protectedId, 'owner')).upload_scope).toBe('personal-library');
    expect(await core.claim(protectedId, 'owner', 'etag', randomUUID())).toBeNull();
    await f.pool.query(personalLibrarySchemaSQL);
    await checkPersonalLibrarySchema(f.pool);
  } finally {
    await f.close();
  }
}, 30000);

it('fully validates all five suffixes and atomically publishes stable files, holds and only video derivative intents', async () => {
  const f = await fixture();
  try {
    const folder = await f.folders.create('owner', randomUUID(), null, '上传');
    const png = await sharp({ create: { width: 2, height: 3, channels: 3, background: '#123456' } })
      .png()
      .toBuffer();
    const jpg = await sharp(png).jpeg().toBuffer();
    const mp3 = Buffer.concat([Buffer.from([255, 251, 144, 100]), Buffer.alloc(413)]);
    for (const [name, data] of [
      ['a.jpg', jpg],
      ['b.JPEG', jpg],
      ['c.png', png],
      ['d.MP4', mp4()],
      ['e.mp3', mp3],
    ] as [string, Buffer][]) {
      const ticket = await f.ticket(name, data, folder.folderId);
      const result = await f.uploads.complete('owner', ticket.uploadId);
      expect(result).toMatchObject({
        uploadId: ticket.uploadId,
        state: 'completed',
        item: { kind: 'file', assetId: ticket.assetId, name, folderId: folder.folderId },
      });
      expect(await f.uploads.complete('owner', ticket.uploadId)).toEqual(result);
      expect(await f.uploads.cancel('owner', ticket.uploadId)).toEqual(result);
    }
    expect(await counts(f.pool)).toEqual({ items: 5, refs: 6, history: 0, derivatives: 1 });
    expect(
      (
        await f.pool.query(
          `SELECT r.asset_id,r.resource_id,r.position_key FROM mio_library_references r
       JOIN mio_asset_derivative_intents i ON i.asset_id=r.asset_id AND i.owner_id=r.owner_id
       WHERE r.consumer_kind='asset-derivative-intent'`,
        )
      ).rows,
    ).toEqual([
      expect.objectContaining({ resource_id: expect.any(String), position_key: 'ordinary' }),
    ]);

    expect((await f.folders.listNodes('owner', folder.folderId, 50)).items).toHaveLength(5);
    const source = (
      await f.pool.query(`SELECT id,revision FROM mio_personal_items WHERE name='a.jpg'`)
    ).rows[0];
    await f.folders.transfer(
      'owner',
      randomUUID(),
      null,
      [{ kind: 'file', libraryItemId: source.id, revision: source.revision }],
      'copy',
    );
    expect(await counts(f.pool)).toEqual({ items: 6, refs: 7, history: 0, derivatives: 1 });
    await f.pool.query(`UPDATE mio_asset_derivative_intents SET error_code='injected-failure'`);
    expect((await f.folders.search('owner', '.mp4', 50)).items).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 30000);

it('accepts exactly 20 MiB and rejects size/header/extension mismatches and damaged images without publishing', async () => {
  const f = await fixture();
  try {
    const exact = await f.ticket('exact.mp4', mp4(MAX_PERSONAL_UPLOAD_BYTES));
    expect(await f.uploads.complete('owner', exact.uploadId)).toMatchObject({
      state: 'completed',
      item: { size: MAX_PERSONAL_UPLOAD_BYTES },
    });
    const giant = await sharp({
      create: { width: 2, height: 2, channels: 3, background: '#123456' },
    })
      .png()
      .toBuffer();
    giant.writeUInt32BE(50000, 16);
    giant.writeUInt32BE(50000, 20);
    giant.writeUInt32BE(crc32(giant.subarray(12, 29)), 29);
    for (const [name, data, code] of [
      ['bad.png', Buffer.from('not a PNG'), 'UPLOAD_FILE_INVALID'],
      ['too-many-pixels.png', giant, 'UPLOAD_FILE_INVALID'],
      ['broken.jpg', Buffer.from([255, 216, 255, 0, 0]), 'UPLOAD_FILE_INVALID'],
      ['broken.png', Buffer.from('89504e470d0a1a0a', 'hex'), 'UPLOAD_FILE_INVALID'],
      ['wrong.mp4', Buffer.from('ID3fakeaudio'), 'UPLOAD_FILE_INVALID'],
      ['wrong.mp3', mp4(), 'UPLOAD_FILE_INVALID'],
      ['empty.mp3', Buffer.alloc(0), 'UPLOAD_SIZE_MISMATCH'],
    ] as [string, Buffer, string][]) {
      const ticket = await f.ticket(name, data.length ? data : Buffer.alloc(1));
      f.bytes.set(`mio/staging/${ticket.assetId}`, data);
      await expect(f.uploads.complete('owner', ticket.uploadId)).rejects.toMatchObject({ code });
      await expect(f.uploads.complete('owner', ticket.uploadId)).rejects.toMatchObject({ code });
      expect(await f.uploads.cancel('owner', ticket.uploadId)).toMatchObject({
        state: 'failed',
        error: { code },
      });
    }
    expect(await counts(f.pool)).toEqual({ items: 1, refs: 2, history: 0, derivatives: 1 });
    expect(
      (await f.pool.query(`SELECT count(*)::int AS count FROM mio_assets WHERE state='ready'`))
        .rows[0].count,
    ).toBe(1);
  } finally {
    await f.close();
  }
}, 30000);

it('arbitrates concurrent complete/cancel with one final fact and never exposes partially published media', async () => {
  const f = await fixture();
  let release = () => {};
  try {
    const ticket = await f.ticket();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    release = () => gate.resolve();
    const copy = f.objects.copy;
    f.objects.copy = vi.fn(async (...args: Parameters<AssetObjectStore['copy']>) => {
      entered.resolve();
      await gate.promise;
      return copy(...args);
    });
    const completing = f.uploads.complete('owner', ticket.uploadId);
    await entered.promise;
    const cancelling = f.uploads.cancel('owner', ticket.uploadId);
    expect(await counts(f.pool)).toEqual({ items: 0, refs: 0, history: 0, derivatives: 0 });
    expect(
      (await f.pool.query('SELECT state FROM mio_assets WHERE id=$1', [ticket.assetId])).rows[0]
        .state,
    ).toBe('pending');
    release();
    const [done, cancel] = await Promise.all([completing, cancelling]);
    expect(cancel).toEqual(done);
    expect(await counts(f.pool)).toEqual({ items: 1, refs: 2, history: 0, derivatives: 1 });
    const other = await f.ticket();
    expect(await f.uploads.cancel('owner', other.uploadId)).toMatchObject({ state: 'cancelled' });
    await expect(f.uploads.complete('owner', other.uploadId)).rejects.toMatchObject({
      code: 'UPLOAD_CANCELLED',
    });
    expect(await f.uploads.cancel('owner', other.uploadId)).toMatchObject({ state: 'cancelled' });
    expect(f.bytes.has(`mio/staging/${other.assetId}`)).toBe(true);
  } finally {
    release();
    await f.close();
  }
});

it('rejects foreign/unknown sessions, deleted targets and expiry without redirecting files to root', async () => {
  const f = await fixture();
  try {
    const folder = await f.folders.create('owner', randomUUID(), null, '目标');
    const ticket = await f.ticket('file.mp4', mp4(), folder.folderId);
    for (const action of ['complete', 'cancel'] as const) {
      await expect(f.uploads[action]('other', ticket.uploadId)).rejects.toMatchObject({
        code: 'UPLOAD_NOT_FOUND',
      });
      await expect(f.uploads[action]('owner', randomUUID())).rejects.toMatchObject({
        code: 'UPLOAD_NOT_FOUND',
      });
    }
    await expect(
      f.uploads.create('other', randomUUID(), folder.folderId, [{ filename: 'f.mp4', size: 32 }]),
    ).rejects.toMatchObject({ code: 'FOLDER_NOT_FOUND' });
    await f.pool.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
      folder.folderId,
    ]);
    await expect(f.uploads.complete('owner', ticket.uploadId)).rejects.toMatchObject({
      code: 'FOLDER_NOT_FOUND',
    });
    const expired = await f.ticket();
    await f.pool.query(`UPDATE mio_assets SET expires_at=now()-interval '1 second' WHERE id=$1`, [
      expired.assetId,
    ]);
    await expect(f.uploads.complete('owner', expired.uploadId)).rejects.toMatchObject({
      code: 'UPLOAD_EXPIRED',
    });
    expect(await f.uploads.cancel('owner', expired.uploadId)).toMatchObject({ state: 'expired' });
    expect(await counts(f.pool)).toEqual({ items: 0, refs: 0, history: 0, derivatives: 0 });
  } finally {
    await f.close();
  }
});

it('rechecks a target changed during the external copy and rolls back late binding failures', async () => {
  const f = await fixture();
  let release = () => {};
  try {
    const folder = await f.folders.create('owner', randomUUID(), null, '竞争目标');
    const ticket = await f.ticket('file.mp4', mp4(), folder.folderId);
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    release = () => gate.resolve();
    const copy = f.objects.copy;
    f.objects.copy = async (...args) => {
      entered.resolve();
      await gate.promise;
      return copy(...args);
    };
    const completing = f.uploads.complete('owner', ticket.uploadId);
    const observed = expect(completing).rejects.toMatchObject({ code: 'FOLDER_NOT_FOUND' });
    await entered.promise;
    await f.pool.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
      folder.folderId,
    ]);
    release();
    await observed;
    f.objects.copy = copy;
    const fail = await f.ticket();
    await f.pool
      .query(`CREATE FUNCTION reject_upload_hold() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'injected-hold-failure'; END $f$;
      CREATE TRIGGER reject_upload_hold BEFORE INSERT ON mio_library_references FOR EACH ROW WHEN (NEW.consumer_kind='asset-derivative-intent') EXECUTE FUNCTION reject_upload_hold()`);
    await expect(f.uploads.complete('owner', fail.uploadId)).rejects.toThrow();
    expect(await counts(f.pool)).toEqual({ items: 0, refs: 0, history: 0, derivatives: 0 });
    expect(
      (await f.pool.query('SELECT state FROM mio_assets WHERE id=$1', [fail.assetId])).rows[0]
        .state,
    ).toBe('pending');
    await f.pool.query('DROP TRIGGER reject_upload_hold ON mio_library_references');
    expect(await f.uploads.complete('owner', fail.uploadId)).toMatchObject({ state: 'completed' });
  } finally {
    release();
    await f.close();
  }
});

it('rejects general finalization even without the personal HTTP feature and retains retryable source failures', async () => {
  const f = await fixture();
  const core = new AssetStore(new Pool({ connectionString: f.db.url }));
  const service = createAssetService(core, f.objects);
  try {
    const ticket = await f.ticket();
    await expect(
      service.complete({ userId: 'owner', sessionId: 's' }, ticket.assetId),
    ).rejects.toMatchObject({ code: 'ASSET_UPLOAD_SCOPE_REQUIRED' });
    f.bytes.delete(`mio/staging/${ticket.assetId}`);
    await expect(f.uploads.complete('owner', ticket.uploadId)).rejects.toMatchObject({
      code: 'UPLOAD_NOT_UPLOADED',
    });
    f.bytes.set(`mio/staging/${ticket.assetId}`, mp4());
    const original = f.objects.readMedia!;
    f.objects.readMedia = async (...args) => {
      const data = await original(...args);
      const changed = mp4();
      changed[31] = 1;
      f.bytes.set(args[0], changed);
      return data;
    };
    await expect(f.uploads.complete('owner', ticket.uploadId)).rejects.toMatchObject({
      code: 'UPLOAD_SOURCE_CHANGED',
    });
    expect(await counts(f.pool)).toEqual({ items: 0, refs: 0, history: 0, derivatives: 0 });
    f.objects.readMedia = original;
    expect(await f.uploads.complete('owner', ticket.uploadId)).toMatchObject({
      state: 'completed',
    });
  } finally {
    await service.close();
    await f.close();
  }
});

it('hashes validated upload bytes instead of opaque ETags or forged uploader metadata', async () => {
  const f = await fixture();
  try {
    const data = mp4(64);
    const ticket = await f.ticket('verified.mp4', data);
    const expected = createHash('sha256').update(data).digest('hex');
    const untrusted = await f.objects.head('mio/staging/' + ticket.assetId);
    expect(untrusted.etag).not.toBe(expected);
    expect(untrusted.sha256).not.toBe(expected);
    await f.uploads.complete('owner', ticket.uploadId);
    const rows = (
      await f.pool.query('SELECT * FROM mio_library_asset_integrity WHERE asset_id=$1', [
        ticket.assetId,
      ])
    ).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      owner_id: 'owner',
      size_bytes: String(data.length),
      sha256: expected,
    });
    await f.uploads.complete('owner', ticket.uploadId);
    expect(
      (
        await f.pool.query('SELECT * FROM mio_library_asset_integrity WHERE asset_id=$1', [
          ticket.assetId,
        ])
      ).rows,
    ).toEqual(rows);
  } finally {
    await f.close();
  }
});
