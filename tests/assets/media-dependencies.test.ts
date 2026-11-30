import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL, checkAssetLibrarySchema } from '../../src/asset-library/schema.ts';
import { bindMediaDerivatives } from '../../src/asset-library/media-dependencies.ts';
import { createHistoryStore } from '../../src/asset-library/history.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import { authDatabase } from '../support/auth-database.ts';

it('bulk-binds 4096 exact ancillary files, preserves independent source edges, and never grants selection', async () => {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.url });
  onTestFinished(async () => {
    await pool.end();
    await db.close();
  });
  await pool.query(assetSchemaSQL);
  await pool.query(assetLibrarySchemaSQL);
  await pool.query(computeSchemaSQL);
  const sourceId = randomUUID(),
    otherSource = randomUUID(),
    job = randomUUID();
  for (const id of [sourceId, otherSource])
    await pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,raw_key,state,expires_at)
       VALUES($1,'owner','source.mp4','video/mp4',3,$2,'ready',now())`,
      [id, `mio/raw/${id}/${id}`],
    );
  const files = Array.from({ length: 4096 }, (_, index) => ({
    assetId: randomUUID(),
    name: `seg-${index}.ts`,
    key: `media-fixture/${job}/${index}.ts`,
    sizeBytes: 3,
    etag: 'fixed-etag',
    contentType: 'video/mp2t',
  }));
  await pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,raw_key,state,source_etag,expires_at,asset_kind)
     SELECT id,'owner',name,'video/mp2t',3,key,'ready','fixed-etag',now(),'derived'
     FROM unnest($1::uuid[],$2::text[],$3::text[]) AS f(id,name,key)`,
    [files.map((f) => f.assetId), files.map((f) => f.name), files.map((f) => f.key)],
  );
  const bind = async (owner = 'owner', parent = sourceId, subset = files) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await bindMediaDerivatives(
        client,
        owner,
        job,
        {
          assetId: parent,
          key: `mio/raw/${parent}/${parent}`,
          sizeBytes: 3,
          etag: 'raw-etag',
        },
        subset,
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  };
  await bind();
  const before = (
    await pool.query(
      'SELECT * FROM mio_library_media_dependencies ORDER BY position_key COLLATE "C"',
    )
  ).rows;
  expect(before).toHaveLength(4096);
  expect(
    before.map((row) => ({
      parent: row.source_asset_id,
      child: row.asset_id,
      position: row.position_key,
    })),
  ).toEqual(
    files
      .map((file) => ({ parent: sourceId, child: file.assetId, position: file.name }))
      .sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0)),
  );
  await pool.query(assetLibrarySchemaSQL);
  await checkAssetLibrarySchema(pool);
  await bind();
  expect(
    (
      await pool.query(
        'SELECT * FROM mio_library_media_dependencies ORDER BY position_key COLLATE "C"',
      )
    ).rows,
  ).toEqual(before);
  await expect(bind('other')).rejects.toThrow('LIBRARY_DEPENDENCY_SOURCE_INVALID');
  await expect(bind('owner', otherSource)).rejects.toThrow('LIBRARY_DEPENDENCY_CONFLICT');
  await expect(bind('owner', sourceId, [{ ...files[0]!, etag: 'different' }])).rejects.toThrow(
    'LIBRARY_DEPENDENCY_FILE_INVALID',
  );
  expect(
    (
      await pool.query(
        'SELECT * FROM mio_library_media_dependencies ORDER BY position_key COLLATE "C"',
      )
    ).rows,
  ).toEqual(before);
  expect((await pool.query('SELECT 1 FROM mio_library_references')).rowCount).toBe(0);
  const history = await createHistoryStore(db.url, 'fixture-secret', {
    downloadUrl: () => 'signed',
  });
  try {
    expect(await history.resolve('owner', [sourceId, files[0]!.assetId])).toEqual({
      items: [
        { assetId: sourceId, available: false },
        { assetId: files[0]!.assetId, available: false },
      ],
    });
  } finally {
    await history.close();
  }
  await pool.query('DROP TABLE mio_library_media_dependencies');
  await expect(checkAssetLibrarySchema(pool)).rejects.toMatchObject({ code: '42P01' });
});
