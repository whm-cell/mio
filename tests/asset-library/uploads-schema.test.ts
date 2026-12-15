import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import {
  accountClosureTables,
  checkAccountClosureSchema,
} from '../../src/account-deletion/domain-schema.ts';
import { releaseDeletedAccountHolds } from '../../src/assets/account-deletion.ts';
import { handoffAssetBootstrap } from '../../src/asset-library/references.ts';
import {
  checkPersonalLibrarySchema,
  personalLibraryTables,
} from '../../src/personal-library/schema.ts';
import { PersonalUploadStore } from '../../src/personal-library/upload-store.ts';
import { createPersonalUploads } from '../../src/personal-library/uploads.ts';
import { libraryFixture } from './fixture.ts';
import { uploadSamples, uploadsFixture } from './uploads-fixture.ts';

type Fixture = Awaited<ReturnType<typeof libraryFixture>>;

async function relations(f: Fixture, ownerId = f.ownerId) {
  const assetId = await f.asset(ownerId);
  const folderId = (
    await f.pool.query<{ id: string }>(
      `INSERT INTO mio_personal_folders(owner_id,name,display_depth)
      VALUES($1,$2,2) RETURNING id`,
      [ownerId, randomUUID()],
    )
  ).rows[0]!.id;
  const itemId = (
    await f.pool.query<{ id: string }>(
      `INSERT INTO mio_personal_items(owner_id,folder_id,name,asset_id,media_type,source)
      VALUES($1,$2,'图片.png',$3,'image','{"kind":"local_upload"}') RETURNING id`,
      [ownerId, folderId, assetId],
    )
  ).rows[0]!.id;
  return { assetId, folderId, itemId };
}

it('keeps one upload per asset and enforces same-owner asset, target-folder and completed-item foreign keys', async () => {
  const f = await libraryFixture();
  const own = await relations(f);
  const other = await relations(f, f.otherId);
  const spare = await f.asset();
  await f.pool.query(
    'INSERT INTO mio_personal_uploads(asset_id,owner_id,target_folder_id) VALUES($1,$2,$3)',
    [own.assetId, f.ownerId, own.folderId],
  );
  expect((await f.pool.query('SELECT * FROM mio_personal_uploads')).rows).toEqual([
    {
      asset_id: own.assetId,
      owner_id: f.ownerId,
      target_folder_id: own.folderId,
      state: 'pending',
      library_item_id: null,
    },
  ]);
  await expect(
    f.pool.query('INSERT INTO mio_personal_uploads(asset_id,owner_id) VALUES($1,$2)', [
      own.assetId,
      f.ownerId,
    ]),
  ).rejects.toMatchObject({ code: '23505', constraint: 'mio_personal_uploads_pkey' });
  for (const assetId of [other.assetId, randomUUID()])
    await expect(
      f.pool.query('INSERT INTO mio_personal_uploads(asset_id,owner_id) VALUES($1,$2)', [
        assetId,
        f.ownerId,
      ]),
    ).rejects.toMatchObject({ code: '23503' });
  await expect(
    f.pool.query(
      'INSERT INTO mio_personal_uploads(asset_id,owner_id,target_folder_id) VALUES($1,$2,$3)',
      [spare, f.ownerId, other.folderId],
    ),
  ).rejects.toMatchObject({ code: '23503' });
  await expect(
    f.pool.query(
      `INSERT INTO mio_personal_uploads(asset_id,owner_id,state,library_item_id)
      VALUES($1,$2,'completed',$3)`,
      [spare, f.ownerId, other.itemId],
    ),
  ).rejects.toMatchObject({ code: '23503' });
  for (const [column, value] of [
    ['owner_id', f.otherId],
    ['asset_id', other.assetId],
    ['target_folder_id', other.folderId],
  ])
    await expect(
      f.pool.query(`UPDATE mio_personal_uploads SET ${column}=$2 WHERE asset_id=$1`, [
        own.assetId,
        value,
      ]),
    ).rejects.toMatchObject({ code: '23503' });
  await expect(
    f.pool.query(
      `UPDATE mio_personal_uploads SET state='completed',library_item_id=$2 WHERE asset_id=$1`,
      [own.assetId, other.itemId],
    ),
  ).rejects.toMatchObject({ code: '23503' });
  await f.pool.query(
    `UPDATE mio_personal_uploads SET state='completed',library_item_id=$2 WHERE asset_id=$1`,
    [own.assetId, own.itemId],
  );
  await expect(
    f.pool.query('DELETE FROM mio_personal_items WHERE id=$1', [own.itemId]),
  ).rejects.toMatchObject({ code: '23503' });
  expect((await f.pool.query('SELECT library_item_id FROM mio_personal_uploads')).rows).toEqual([
    { library_item_id: own.itemId },
  ]);
});

it('allows pending/cancelled only without an item and completed only with an item', async () => {
  const f = await libraryFixture();
  const own = await relations(f);
  await f.pool.query('INSERT INTO mio_personal_uploads(asset_id,owner_id) VALUES($1,$2)', [
    own.assetId,
    f.ownerId,
  ]);
  for (const state of ['pending', 'cancelled', 'completed']) {
    for (const itemId of [null, own.itemId]) {
      const update = f.pool.query(
        'UPDATE mio_personal_uploads SET state=$2,library_item_id=$3 WHERE asset_id=$1 RETURNING state,library_item_id',
        [own.assetId, state, itemId],
      );
      if ((state === 'completed') === (itemId !== null))
        expect((await update).rows).toEqual([{ state, library_item_id: itemId }]);
      else await expect(update).rejects.toMatchObject({ code: '23514' });
    }
  }
  await expect(
    f.pool.query(`UPDATE mio_personal_uploads SET state='ready' WHERE asset_id=$1`, [own.assetId]),
  ).rejects.toMatchObject({ code: '23514' });
  await expect(
    f.pool.query('UPDATE mio_personal_uploads SET state=NULL WHERE asset_id=$1', [own.assetId]),
  ).rejects.toMatchObject({ code: '23502' });
});

it('registers uploads in account closure and rejects closed-owner INSERT and UPDATE without affecting other owners', async () => {
  const f = await libraryFixture();
  const own = await relations(f);
  const other = await relations(f, f.otherId);
  const spare = await f.asset();
  expect(personalLibraryTables).toContain('mio_personal_uploads');
  expect(accountClosureTables).toContainEqual(['mio_personal_uploads', 'owner_id']);
  await f.pool.query(
    `INSERT INTO mio_personal_uploads(asset_id,owner_id,target_folder_id)
      VALUES($1,$2,$3),($4,$5,$6)`,
    [own.assetId, f.ownerId, own.folderId, other.assetId, f.otherId, other.folderId],
  );
  const domain = new AccountDomainStore(f.pool);
  await domain.closeAccount(f.ownerId, new Date('2026-11-29T12:00:00Z'));
  await expect(
    f.pool.query('INSERT INTO mio_personal_uploads(asset_id,owner_id) VALUES($1,$2)', [
      spare,
      f.ownerId,
    ]),
  ).rejects.toThrow('ACCOUNT_DELETED');
  await expect(
    f.pool.query(`UPDATE mio_personal_uploads SET state='cancelled' WHERE asset_id=$1`, [
      own.assetId,
    ]),
  ).rejects.toThrow('ACCOUNT_DELETED');
  await expect(
    f.pool.query('UPDATE mio_personal_uploads SET owner_id=$2 WHERE asset_id=$1', [
      other.assetId,
      f.ownerId,
    ]),
  ).rejects.toThrow('ACCOUNT_DELETED');
  await f.pool.query(`UPDATE mio_personal_uploads SET state='cancelled' WHERE asset_id=$1`, [
    other.assetId,
  ]);
  expect(
    (await f.pool.query('SELECT state FROM mio_personal_uploads WHERE asset_id=$1', [own.assetId]))
      .rows,
  ).toEqual([{ state: 'pending' }]);
  expect(
    (
      await f.pool.query('SELECT owner_id,state FROM mio_personal_uploads WHERE asset_id=$1', [
        other.assetId,
      ])
    ).rows,
  ).toEqual([{ owner_id: f.otherId, state: 'cancelled' }]);
});

it('checks exact thin upload columns and missing/disabled/incomplete account fences without repairing them', async () => {
  const f = await libraryFixture();
  const client = await f.pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await checkPersonalLibrarySchema(client);
    await client.query('ROLLBACK');
  } finally {
    client.release();
  }
  const columns = await f.pool.query(
    `SELECT attname AS name,atttypid::int AS type,attnotnull AS required FROM pg_attribute
      WHERE attrelid='mio_personal_uploads'::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum`,
  );
  expect(columns.rows).toEqual([
    { name: 'asset_id', type: 2950, required: true },
    { name: 'owner_id', type: 25, required: true },
    { name: 'target_folder_id', type: 2950, required: false },
    { name: 'state', type: 25, required: true },
    { name: 'library_item_id', type: 2950, required: false },
  ]);
  await f.pool.query('ALTER TABLE mio_personal_uploads ADD COLUMN staging_key text');
  await expect(checkPersonalLibrarySchema(f.pool)).rejects.toThrow('incompatible columns');
  await f.pool.query('ALTER TABLE mio_personal_uploads DROP COLUMN staging_key');
  await f.pool.query('ALTER TABLE mio_personal_uploads ALTER COLUMN state DROP NOT NULL');
  await expect(checkPersonalLibrarySchema(f.pool)).rejects.toThrow('incompatible columns');
  await f.pool.query('ALTER TABLE mio_personal_uploads ALTER COLUMN state SET NOT NULL');
  await f.pool.query('ALTER TABLE mio_personal_uploads ALTER COLUMN state TYPE varchar(20)');
  await expect(checkPersonalLibrarySchema(f.pool)).rejects.toThrow('incompatible columns');
  await f.pool.query('ALTER TABLE mio_personal_uploads ALTER COLUMN state TYPE text');
  await f.pool.query('ALTER TABLE mio_personal_uploads DISABLE TRIGGER mio_closed_account_write');
  await expect(checkPersonalLibrarySchema(f.pool)).rejects.toThrow('account closure fences');
  await expect(checkAccountClosureSchema(f.pool)).rejects.toThrow('ACCOUNT_CLOSURE_SCHEMA');
  await f.pool.query('DROP TRIGGER mio_closed_account_write ON mio_personal_uploads');
  await expect(checkPersonalLibrarySchema(f.pool)).rejects.toThrow('account closure fences');
  expect(
    (
      await f.pool.query(
        `SELECT tgname FROM pg_trigger WHERE tgrelid='mio_personal_uploads'::regclass
      AND tgname='mio_closed_account_write'`,
      )
    ).rows,
  ).toEqual([]);
  await f.pool.query(`CREATE TRIGGER mio_closed_account_write BEFORE INSERT ON mio_personal_uploads
    FOR EACH ROW EXECUTE FUNCTION mio_guard_closed_account('owner_id')`);
  await expect(checkPersonalLibrarySchema(f.pool)).rejects.toThrow('account closure fences');
  await f.pool.query('DROP TRIGGER mio_closed_account_write ON mio_personal_uploads');
  await f.pool
    .query(`CREATE TRIGGER mio_closed_account_write BEFORE INSERT OR UPDATE ON mio_personal_uploads
    FOR EACH ROW EXECUTE FUNCTION mio_guard_closed_account('owner_id')`);
  await checkPersonalLibrarySchema(f.pool);
  await checkAccountClosureSchema(f.pool);
});

it('detects each removed upload identity or completed-item constraint during read-only startup checks', async () => {
  const f = await libraryFixture();
  const constraints = await f.pool.query<{ name: string; definition: string }>(
    `SELECT conname AS name,pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conrelid='mio_personal_uploads'::regclass AND
        (contype IN ('p','f') OR (contype='c' AND pg_get_constraintdef(oid) LIKE '%library_item_id IS NOT NULL%'))
      ORDER BY conname`,
  );
  expect(constraints.rows).toHaveLength(6);
  for (const { name, definition } of constraints.rows) {
    await f.pool.query(`ALTER TABLE mio_personal_uploads DROP CONSTRAINT "${name}"`);
    await expect(checkPersonalLibrarySchema(f.pool)).rejects.toThrow(
      'upload identity and terminal constraints',
    );
    expect(
      (
        await f.pool.query(
          `SELECT conname FROM pg_constraint WHERE conrelid='mio_personal_uploads'::regclass AND conname=$1`,
          [name],
        )
      ).rows,
    ).toEqual([]);
    await f.pool.query(`ALTER TABLE mio_personal_uploads ADD CONSTRAINT "${name}" ${definition}`);
    await checkPersonalLibrarySchema(f.pool);
  }
});

it('releases more than 100 uploads/items/folders in bounded FK-safe passes and preserves other owners', async () => {
  const f = await libraryFixture();
  const root = randomUUID();
  // Pending-only folders sort first, while completed bindings are inserted in reverse item order.
  // Neither an item nor an otherwise empty folder is deletable until its upload binding is gone.
  const records = Array.from({ length: 310 }, (_, index) => ({
    assetId: randomUUID(),
    folderId:
      index < 105 ? `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}` : randomUUID(),
    itemId: randomUUID(),
  }));
  const completed = records.slice(105);
  await f.pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
      SELECT id,$1,'图片.png','image/png',42,'mio/staging/'||id,
        CASE WHEN n>105 THEN 'mio/raw/'||id||'/'||id ELSE NULL END,
        CASE WHEN n>105 THEN 'ready' ELSE 'pending' END,now()+interval '24 hours'
      FROM unnest($2::uuid[]) WITH ORDINALITY AS a(id,n)`,
    [f.ownerId, records.map((row) => row.assetId)],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_folders(id,owner_id,name,display_depth) VALUES($1,$2,'根目录',2)`,
    [root, f.ownerId],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_folders(id,owner_id,parent_id,name,display_depth)
      SELECT id,$1,$2,'目录'||n,3 FROM unnest($3::uuid[]) WITH ORDINALITY AS f(id,n)`,
    [f.ownerId, root, records.map((row) => row.folderId)],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_items(id,owner_id,folder_id,name,asset_id,media_type,source)
      SELECT id,$1,folder_id,'图片.png',asset_id,'image','{"kind":"local_upload"}'
      FROM unnest($2::uuid[],$3::uuid[],$4::uuid[]) AS i(id,folder_id,asset_id)`,
    [
      f.ownerId,
      completed.map((row) => row.itemId),
      completed.map((row) => row.folderId),
      completed.map((row) => row.assetId),
    ],
  );
  const reversed = completed.toReversed();
  await f.pool.query(
    `INSERT INTO mio_personal_uploads(asset_id,owner_id,target_folder_id,state,library_item_id)
      SELECT asset_id,$1,folder_id,'completed',item_id
      FROM unnest($2::uuid[],$3::uuid[],$4::uuid[]) AS u(asset_id,folder_id,item_id)`,
    [
      f.ownerId,
      reversed.map((row) => row.assetId),
      reversed.map((row) => row.folderId),
      reversed.map((row) => row.itemId),
    ],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_uploads(asset_id,owner_id,target_folder_id)
      SELECT asset_id,$1,folder_id FROM unnest($2::uuid[],$3::uuid[]) AS u(asset_id,folder_id)`,
    [
      f.ownerId,
      records.slice(0, 105).map((row) => row.assetId),
      records.slice(0, 105).map((row) => row.folderId),
    ],
  );
  await f.pool.query(
    `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
      SELECT $1,asset_id,'personal_item',item_id::text FROM unnest($2::uuid[],$3::uuid[]) AS h(asset_id,item_id)`,
    [f.ownerId, completed.map((row) => row.assetId), completed.map((row) => row.itemId)],
  );
  await f.transaction((client) =>
    handoffAssetBootstrap(
      client,
      f.ownerId,
      completed.map((row) => row.assetId),
    ),
  );
  const other = await relations(f, f.otherId);
  await f.pool.query(
    `INSERT INTO mio_personal_uploads(asset_id,owner_id,target_folder_id,state,library_item_id)
      VALUES($1,$2,$3,'completed',$4)`,
    [other.assetId, f.otherId, other.folderId, other.itemId],
  );
  const tables = [
    'mio_personal_uploads',
    'mio_personal_items',
    'mio_personal_folders',
    'mio_asset_holders',
  ];
  const counts = () =>
    Promise.all(
      tables.map(
        async (table) =>
          (
            await f.pool.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM ${table} WHERE owner_id=$1`,
              [f.ownerId],
            )
          ).rows[0]!.n,
      ),
    );
  const survivors = await Promise.all(
    tables.map(
      async (table) =>
        (await f.pool.query(`SELECT * FROM ${table} WHERE owner_id=$1`, [f.otherId])).rows,
    ),
  );
  const domain = new AccountDomainStore(f.pool);
  await domain.closeAccount(f.ownerId, new Date('2026-11-29T12:00:00Z'));
  let previous = await counts();
  expect(previous).toEqual([310, 205, 311, 205]);
  let passes = 0;
  let done = false;
  while (!done && passes < 10) {
    const result = await releaseDeletedAccountHolds(domain, f.ownerId);
    const current = await counts();
    for (const [index, count] of current.entries()) {
      expect(previous[index]! - count).toBeGreaterThanOrEqual(0);
      expect(previous[index]! - count).toBeLessThanOrEqual(100);
    }
    if (passes === 0) {
      expect(current[0]).toBe(210);
      expect(current[1]).toBeGreaterThanOrEqual(105);
      expect(
        (
          await f.pool.query(
            `SELECT count(*)::int AS n FROM mio_personal_uploads u
          JOIN mio_personal_folders f ON f.owner_id=u.owner_id AND f.id=u.target_folder_id
          WHERE u.owner_id=$1 AND u.state='pending'`,
            [f.ownerId],
          )
        ).rows[0]!.n,
      ).toBeGreaterThanOrEqual(5);
    }
    expect(result.remaining).toBe(current.reduce((sum, count) => sum + count, 0));
    if (current.some((count) => count !== 0)) expect(result.done).toBe(false);
    previous = current;
    done = result.done;
    passes++;
  }
  expect(done).toBe(true);
  expect(passes).toBeGreaterThanOrEqual(4);
  expect(previous).toEqual([0, 0, 0, 0]);
  expect(
    await Promise.all(
      tables.map(
        async (table) =>
          (await f.pool.query(`SELECT * FROM ${table} WHERE owner_id=$1`, [f.otherId])).rows,
      ),
    ),
  ).toEqual(survivors);
  expect(
    (await f.pool.query('SELECT count(*)::int AS n FROM mio_assets WHERE owner_id=$1', [f.ownerId]))
      .rows[0]!.n,
  ).toBe(310);
  expect(
    (await f.pool.query('SELECT id FROM mio_assets WHERE id=$1', [other.assetId])).rows,
  ).toEqual([{ id: other.assetId }]);
});

it('completes ten independent owners concurrently through a five-connection pool without holding PG connections during HEAD', async () => {
  const f = await uploadsFixture();
  const pool = new Pool({
    connectionString: f.database.url,
    max: 5,
    connectionTimeoutMillis: 2000,
    statement_timeout: 4000,
    query_timeout: 4500,
  });
  const uploads = createPersonalUploads(new PersonalUploadStore(pool, true), f.objects);
  onTestFinished(async () => {
    await uploads.close();
    await pool.end();
  });
  const image = (await uploadSamples())[2]!;
  const owners = Array.from({ length: 10 }, () => randomUUID());
  const staged = [];
  for (const ownerId of owners) {
    const {
      items: [receipt],
    } = await uploads.create(ownerId, {
      targetFolderId: null,
      files: [
        { filename: image.filename, contentType: image.contentType, size: image.bytes.byteLength },
      ],
    });
    f.stage(receipt!, image.bytes, image.contentType);
    staged.push({ ownerId, assetId: receipt!.assetId });
  }
  const resume = Promise.withResolvers<void>();
  const head = f.objects.head.getMockImplementation()!;
  f.objects.head.mockImplementation(async (...args) => {
    await resume.promise;
    return head(...args);
  });
  // All ten confirmations must reach out-of-tx HEAD concurrently even on a 5-connection pool.
  const completions = Promise.allSettled(
    staged.map(({ ownerId, assetId }) => uploads.complete(ownerId, assetId)),
  );
  try {
    await vi.waitFor(() => expect(f.objects.head).toHaveBeenCalledTimes(10), { timeout: 3000 });
    // Zero PG connections are held during COS HEAD.
    expect(pool.idleCount).toBe(pool.totalCount);
    expect(pool.waitingCount).toBe(0);
    resume.resolve();
    const results = await completions;
    for (const [index, result] of results.entries()) {
      expect(result.status, JSON.stringify(result)).toBe('fulfilled');
      if (result.status === 'fulfilled')
        expect(result.value).toMatchObject({
          status: 'completed',
          item: {
            assetId: staged[index]!.assetId,
            name: image.filename,
            mediaType: 'image',
            revision: 1,
          },
        });
    }
    expect(pool.waitingCount).toBe(0);
    expect(f.objects.copy).not.toHaveBeenCalled();
    expect(
      (
        await f.pool.query(
          `SELECT count(*)::int AS n FROM mio_personal_uploads u JOIN mio_assets a ON a.id=u.asset_id
        JOIN mio_personal_items i ON i.id=u.library_item_id AND i.owner_id=u.owner_id
        WHERE u.owner_id=ANY($1::text[]) AND u.state='completed' AND a.state='ready'
          AND a.staging_key=a.raw_key AND a.staging_deleted_at IS NOT NULL`,
          [owners],
        )
      ).rows[0]!.n,
    ).toBe(10);
    const reservations = await f.pool.query(
      `SELECT g.owner_id, g.object_key, g.state, t.asset_id FROM mio_asset_gc_objects g
       LEFT JOIN mio_asset_thumbnails t ON t.thumbnail_key=g.object_key AND t.owner_id=g.owner_id
       WHERE g.owner_id=ANY($1::text[])`,
      [owners],
    );
    // The only reservations are the ten adopted thumbnails. No original is queued for GC.
    expect(reservations.rows).toHaveLength(10);
    for (const { ownerId, assetId } of staged)
      expect(reservations.rows).toContainEqual({
        owner_id: ownerId,
        asset_id: assetId,
        object_key: `mio/thumbnails/${assetId}.webp`,
        state: 'held',
      });
  } finally {
    resume.resolve();
    await completions;
  }
});
