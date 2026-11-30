import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished } from 'vitest';
import { assetSchemaSQL, checkAssetSchema } from '../../src/assets/schema.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { personalLibrarySchemaSQL } from '../../src/asset-library/personal-schema.ts';
import { PersonalUploads } from '../../src/asset-library/personal-uploads.ts';
import { authDatabase } from '../support/auth-database.ts';

async function fixture() {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  onTestFinished(async () => {
    try {
      await pool.end();
    } finally {
      await database.close();
    }
  });
  await pool.query(assetSchemaSQL);
  return { pool, store: new AssetStore(pool) };
}

it('records the raw upload owner and enforces one origin for an existing asset', async () => {
  const { pool, store } = await fixture();
  const id = randomUUID();
  expect(await store.create(id, 'owner', 'file.png', 'image/png', 16)).toMatchObject({
    id,
    owner_id: 'owner',
    state: 'pending',
    raw_key: null,
    staging_key: `mio/staging/${id}`,
  });
  const origins = () => pool.query('SELECT asset_id,owner_id FROM mio_asset_direct_uploads');
  expect((await origins()).rows).toEqual([{ asset_id: id, owner_id: 'owner' }]);
  await expect(store.create(id, 'other', 'other.png', 'image/png', 16)).rejects.toMatchObject({
    code: '23505',
  });
  await expect(
    pool.query('INSERT INTO mio_asset_direct_uploads(asset_id,owner_id) VALUES($1,$2)', [
      id,
      'other',
    ]),
  ).rejects.toMatchObject({ code: '23505' });
  await expect(
    pool.query('INSERT INTO mio_asset_direct_uploads(asset_id,owner_id) VALUES($1,$2)', [
      randomUUID(),
      'owner',
    ]),
  ).rejects.toMatchObject({ code: '23503' });
  expect((await origins()).rows).toEqual([{ asset_id: id, owner_id: 'owner' }]);
  expect((await store.owned(id, 'owner')).filename).toBe('file.png');
});

it('rolls back the pending asset when its origin insert fails and permits a clean retry', async () => {
  const { pool, store } = await fixture();
  const id = randomUUID();
  await pool.query(`CREATE FUNCTION reject_direct_upload_origin() RETURNS trigger
    LANGUAGE plpgsql AS $body$
    BEGIN RAISE EXCEPTION 'injected-origin-failure'; END;
    $body$;
    CREATE TRIGGER reject_direct_upload_origin BEFORE INSERT ON mio_asset_direct_uploads
      FOR EACH ROW EXECUTE FUNCTION reject_direct_upload_origin()`);
  await expect(store.create(id, 'owner', 'file.png', 'image/png', 16)).rejects.toMatchObject({
    code: 'P0001',
    message: 'injected-origin-failure',
  });
  expect(
    (
      await pool.query(`SELECT
        (SELECT count(*)::integer FROM mio_assets) AS assets,
        (SELECT count(*)::integer FROM mio_asset_direct_uploads) AS origins`)
    ).rows,
  ).toEqual([{ assets: 0, origins: 0 }]);
  await pool.query('DROP TRIGGER reject_direct_upload_origin ON mio_asset_direct_uploads');
  expect(await store.create(id, 'owner', 'file.png', 'image/png', 16)).toMatchObject({
    id,
    state: 'pending',
  });
  expect((await pool.query('SELECT asset_id,owner_id FROM mio_asset_direct_uploads')).rows).toEqual(
    [{ asset_id: id, owner_id: 'owner' }],
  );
});

it('never backfills legacy, generated or personal media and preserves raw origins across migration reruns', async () => {
  const { pool, store } = await fixture();
  const legacy = randomUUID();
  await pool.query('DROP TABLE mio_asset_direct_uploads');
  await pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
     VALUES($1,'owner','legacy.png','image/png',16,$2,$3,'ready',now()+interval '24 hours')`,
    [legacy, `mio/staging/${legacy}`, `mio/raw/${legacy}/legacy`],
  );
  await pool.query(assetSchemaSQL);
  expect((await pool.query('SELECT asset_id FROM mio_asset_direct_uploads')).rows).toEqual([]);
  await pool.query(assetLibrarySchemaSQL);
  await pool.query(personalLibrarySchemaSQL);
  const generated = randomUUID();
  await store.publishAudio({
    assetId: generated,
    ownerId: 'owner',
    filename: 'generated.mp3',
    contentType: 'audio/mpeg',
    sizeBytes: 16,
    sha256: 'a'.repeat(64),
    key: `mio/audio/${generated}.mp3`,
    etag: 'generated-etag',
    reference: { consumerKind: 'audio-output', resourceId: randomUUID() },
  });
  const bytes = Buffer.alloc(16);
  bytes.writeUInt32BE(16, 0);
  bytes.write('ftyp', 4);
  const uploads = new PersonalUploads(pool, {
    uploadUrl: (key) => `https://upload.invalid/${key}`,
    downloadUrl: (key) => `https://download.invalid/${key}`,
    head: async () => ({ size: bytes.length, etag: 'personal-etag' }),
    readMedia: async () => bytes,
    copy: async () => {},
    delete: async () => {},
  });
  const batch = await uploads.create('owner', randomUUID(), null, [
    { filename: 'personal.mp4', contentType: 'video/mp4', size: bytes.length },
  ]);
  const ticket = batch.items[0]!;
  if (!('uploadId' in ticket)) throw new Error(ticket.error.code);
  expect(await uploads.complete('owner', ticket.uploadId)).toMatchObject({ state: 'completed' });
  expect(
    (await pool.query("SELECT count(*)::integer AS count FROM mio_assets WHERE state='ready'"))
      .rows,
  ).toEqual([{ count: 3 }]);
  expect((await pool.query('SELECT asset_id,purpose FROM mio_asset_upload_policies')).rows).toEqual(
    [{ asset_id: ticket.assetId, purpose: 'personal-library' }],
  );
  expect((await pool.query('SELECT asset_id FROM mio_asset_direct_uploads')).rows).toEqual([]);

  const direct = randomUUID();
  await store.create(direct, 'owner', 'direct.png', 'image/png', 16);
  const lease = randomUUID();
  expect(await store.claim(direct, 'owner', 'raw-etag', lease)).toMatchObject({
    state: 'finalizing',
  });
  expect(await store.commit(direct, 'owner', lease, `mio/raw/${direct}/confirmed`)).toMatchObject({
    state: 'ready',
  });
  const snapshotSQL = `SELECT
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM mio_assets a) AS assets,
    (SELECT jsonb_agg(to_jsonb(d) ORDER BY d.asset_id) FROM mio_asset_direct_uploads d) AS origins`;
  const before = (await pool.query(snapshotSQL)).rows;
  await pool.query(assetSchemaSQL);
  await pool.query(assetSchemaSQL);
  await checkAssetSchema(pool);
  expect((await pool.query(snapshotSQL)).rows).toEqual(before);
  expect((await pool.query('SELECT asset_id,owner_id FROM mio_asset_direct_uploads')).rows).toEqual(
    [{ asset_id: direct, owner_id: 'owner' }],
  );
});

it('checks the origin schema read-only and refuses a missing migration without creating it', async () => {
  const { pool } = await fixture();
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await checkAssetSchema(client);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
  await pool.query('DROP TABLE mio_asset_direct_uploads');
  await expect(checkAssetSchema(pool)).rejects.toMatchObject({ code: '42P01' });
  expect(
    (await pool.query("SELECT to_regclass('mio_asset_direct_uploads') AS relation")).rows,
  ).toEqual([{ relation: null }]);
});
