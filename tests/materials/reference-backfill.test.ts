import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished } from 'vitest';
import { materialFixture } from './fixture.ts';

it('previews and repeatedly backfills valid material references while reporting inconsistent records', async () => {
  const f = await materialFixture();
  onTestFinished(() => f.close());
  const group = await f.create();
  const firstAsset = randomUUID();
  const secondAsset = randomUUID();
  const foreignAsset = randomUUID();
  for (const [id, owner] of [
    [firstAsset, f.actor.userId],
    [secondAsset, f.actor.userId],
    [foreignAsset, 'other'],
  ]) {
    await f.pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
       VALUES($1,$2,'x.png','image/png',1,$3,$4,'ready',now())`,
      [id, owner, `staging/${id}`, `raw/${id}`],
    );
  }
  const materialIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  for (const [index, asset] of [firstAsset, secondAsset, foreignAsset, firstAsset].entries()) {
    await f.pool.query(
      `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,source_asset_id,asset_type,name,state,registration_credential_version)
       VALUES($1,$2,'onelink',$3,$4,'image','test',$5,1)`,
      [
        materialIds[index],
        f.actor.userId,
        group.groupId,
        asset,
        index === 3 ? 'deleted' : 'active',
      ],
    );
  }
  await f.pool.query(
    `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
     VALUES($1,$2,$3,'material',$4,'source')`,
    [randomUUID(), f.actor.userId, firstAsset, materialIds[1]],
  );
  const run = (apply: boolean) => {
    const result = spawnSync(
      process.execPath,
      ['scripts/service/backfill-material-references.ts', ...(apply ? ['--apply'] : [])],
      {
        encoding: 'utf8',
        env: { ...process.env, MIO_ASSETS_DATABASE_URL: f.database.url },
        timeout: 30000,
      },
    );
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  };
  expect(run(false)).toMatchObject({
    mode: 'preview',
    total: 3,
    invalid_asset: 1,
    missing_reference: 2,
    conflicting_reference: 1,
    stale_reference: 1,
  });
  expect(run(true)).toMatchObject({
    mode: 'apply',
    scanned: 3,
    bound: 1,
    invalid_asset: 1,
    missing_reference: 1,
    conflicting_reference: 1,
    stale_reference: 1,
  });
  expect(run(true)).toMatchObject({
    scanned: 3,
    bound: 0,
    invalid_asset: 1,
    missing_reference: 1,
    conflicting_reference: 1,
    stale_reference: 1,
  });
  const rows = await f.pool.query(
    "SELECT resource_id FROM mio_library_references WHERE consumer_kind='material' ORDER BY resource_id",
  );
  expect(rows.rows.map((row) => row.resource_id).sort()).toEqual(
    [materialIds[0], materialIds[1]].sort(),
  );
});

it('reports an empty original key and does not backfill a material hold for it', async () => {
  const f = await materialFixture();
  onTestFinished(() => f.close());
  const group = await f.create(),
    asset = randomUUID(),
    material = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
     VALUES($1,$2,'x.png','image/png',1,$3,'','ready',now())`,
    [asset, f.actor.userId, `staging/${asset}`],
  );
  await f.pool.query(
    `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,source_asset_id,asset_type,name,state,registration_credential_version)
     VALUES($1,$2,'onelink',$3,$4,'image','test','active',1)`,
    [material, f.actor.userId, group.groupId, asset],
  );
  for (const apply of [false, true]) {
    const result = spawnSync(
      process.execPath,
      ['scripts/service/backfill-material-references.ts', ...(apply ? ['--apply'] : [])],
      {
        encoding: 'utf8',
        env: { ...process.env, MIO_ASSETS_DATABASE_URL: f.database.url },
        timeout: 30000,
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      invalid_asset: 1,
      missing_reference: 1,
      bound: 0,
    });
  }
  expect((await f.pool.query('SELECT id FROM mio_library_references')).rowCount).toBe(0);
});
