import { AccountDomainStore } from '../src/account-deletion/domain-store.ts';
import { createMediaAssetGc } from '../src/assets/gc.ts';
import sharp from 'sharp';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { canvasFixture, document, node } from './canvas/fixture.ts';
import { checkHomeExamplesSchema, homeExamplesSchemaSQL } from '../src/home-examples/schema.ts';
import { clearExample, enqueuePublish } from '../src/home-examples/slots.ts';
import { cleanupRetired } from '../src/home-examples/cleanup.ts';
import { runNextExample } from '../src/home-examples/jobs.ts';
import { HOME_EXAMPLE_OWNER_ID as system } from '../src/home-examples/contracts.ts';
import type { AssetObjectStore } from '../src/assets/contracts.ts';

async function fixture(count = 1) {
  const f = await canvasFixture();
  const { pool, ownerId } = f;
  await pool.query(homeExamplesSchemaSQL);
  await checkHomeExamplesSchema(pool);
  const { projectId, firstCanvasId } = await f.project('测试');
  const ids = await Promise.all(Array.from({ length: count }, () => f.asset()));
  expect(
    (
      await f.request('canvases/' + firstCanvasId, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: document(ids.map((assetId, i) => node('n' + i, 'image', { assetId }))),
      })
    ).status,
  ).toBe(200);
  const copied = new Set<string>();
  const objects: AssetObjectStore = {
    ...f.objects,
    head: async () => ({ size: 42, etag: 'source' }),
    copy: async (_from, to) => {
      copied.add(to);
      return { etag: 'target' };
    },
    delete: async (key) => {
      expect(copied.delete(key)).toBe(true);
    },
  };
  const enqueue = (expectedRevision = 0) =>
    enqueuePublish(pool, 'admin', 'canvas', {
      userId: ownerId,
      projectId,
      expectedRevision,
      title: '冻结版',
    });
  return { ...f, objects, ids, projectId, enqueue, copied };
}

it('serializes simultaneous publications, switches atomically, and never recycles a cleared revision', async () => {
  const f = await fixture();
  const { pool } = f;
  const attempts = await Promise.allSettled([f.enqueue(), f.enqueue()]);
  expect(attempts.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
  expect(attempts.find((item) => item.status === 'rejected')).toMatchObject({
    reason: { status: 409, code: 'HOME_EXAMPLE_PUBLISH_IN_PROGRESS' },
  });
  await expect(clearExample(pool, 'canvas', 0)).rejects.toMatchObject({ status: 409 });
  expect(await runNextExample(f)).toBe(true);
  const slot = async () => (await pool.query('SELECT * FROM mio_home_examples')).rows[0];
  expect(await slot()).toMatchObject({
    revision: 1,
    title: '冻结版',
    source_project_id: f.projectId,
  });
  await expect(f.enqueue()).rejects.toMatchObject({
    status: 409,
    code: 'HOME_EXAMPLE_REVISION_CONFLICT',
  });
  const old = await slot();
  await f.enqueue(1);
  expect(await slot()).toEqual(old);
  await runNextExample(f);
  expect(await slot()).toMatchObject({ revision: 2 });
  expect(await cleanupRetired(pool)).toBe(true);
  expect(
    (await pool.query('SELECT id FROM mio_canvas_projects WHERE id=$1', [old.example_project_id]))
      .rows,
  ).toEqual([]);
  expect(await clearExample(pool, 'canvas', 2)).toEqual({
    slot: 'canvas',
    cleared: true,
    revision: 3,
  });
  expect(await slot()).toBeUndefined();
  await f.enqueue();
  await runNextExample(f);
  expect(await slot()).toMatchObject({ revision: 4 });
  await pool.query('INSERT INTO mio_closed_accounts(user_id,finalized_at) VALUES($1,now())', [
    f.ownerId,
  ]);
  const held = await pool.query(
    `SELECT a.id,a.raw_key FROM mio_home_examples e JOIN mio_canvases c ON c.project_id=e.example_project_id
 JOIN mio_canvas_inputs i ON i.canvas_id=c.id JOIN mio_assets a ON a.id=i.asset_id AND a.owner_id=$1`,
    [system],
  );
  expect(held.rowCount).toBe(1);
  expect(f.copied.has(held.rows[0].raw_key)).toBe(true);
  await expect(
    pool.query("INSERT INTO mio_home_example_claims VALUES($1,'canvas',4,$2,now())", [
      f.ownerId,
      randomUUID(),
    ]),
  ).rejects.toThrow('ACCOUNT_DELETED');
});

it('drains up to eight concurrent copies and compensates all writes on a storage error', async () => {
  const f = await fixture(14);
  let active = 0,
    peak = 0;
  f.objects.copy = async (_from, to) => {
    f.copied.add(to);
    const index = ++active;
    peak = Math.max(peak, index);
    await new Promise<void>((resolve) => setImmediate(resolve));
    active--;
    if (index === 3) throw new Error('COS lost acknowledgement');
    return { etag: 'target' };
  };
  await f.enqueue();
  await runNextExample(f);
  expect(peak).toBe(8);
  expect(f.copied.size).toBe(0);
  expect((await f.pool.query('SELECT status,error_code FROM mio_home_example_jobs')).rows).toEqual([
    { status: 'failed', error_code: 'HOME_EXAMPLE_COPY_FAILED' },
  ]);
  expect((await f.pool.query('SELECT * FROM mio_home_examples')).rowCount).toBe(0);
  expect(
    (await f.pool.query('SELECT id FROM mio_assets WHERE owner_id=$1', [system])).rowCount,
  ).toBe(0);
});

it('holds only a frozen image as the published cover and rolls back failed swaps', async () => {
  const f = await fixture();
  const { pool, ids } = f;
  await pool.query(
    "INSERT INTO mio_asset_thumbnails(asset_id,owner_id,thumbnail_key,content_type,size_bytes,width,height) VALUES($1,$2,'mio/thumbnails/test.webp','image/webp',42,480,240)",
    [ids[0], f.ownerId],
  );
  await f.enqueue();
  await runNextExample(f);
  const slot = async () =>
    (
      await pool.query(
        `SELECT e.revision,e.cover_asset_id,a.content_type,a.raw_key FROM mio_home_examples e JOIN mio_asset_holders h ON h.asset_id=e.cover_asset_id AND h.holder_type='home_example_cover' AND h.holder_id=e.slot JOIN mio_assets a ON a.id=h.asset_id AND a.owner_id=$1`,
        [system],
      )
    ).rows;
  const active = await slot();
  expect(active).toEqual([
    {
      revision: 1,
      cover_asset_id: expect.any(String),
      content_type: 'image/webp',
      raw_key: expect.any(String),
    },
  ]);
  expect(f.copied.has(active[0].raw_key)).toBe(true);
  const gc = createMediaAssetGc(new AccountDomainStore(pool), f.objects, [], false);
  expect(await gc.inspect(system, active[0].cover_asset_id)).toBeNull();
  const stored = new Set(f.copied);
  await f.enqueue(1);
  await pool.query(
    'ALTER TABLE mio_home_examples ADD CONSTRAINT force_swap_failure CHECK (revision<2)',
  );
  await runNextExample(f);
  expect(await slot()).toEqual(active);
  expect(f.copied).toEqual(stored);
  expect((await pool.query('SELECT id FROM mio_home_example_retired_projects')).rowCount).toBe(0);
  await clearExample(pool, 'canvas', 1);
  expect(
    (
      await pool.query('SELECT * FROM mio_asset_holders WHERE asset_id=$1', [
        active[0].cover_asset_id,
      ])
    ).rows,
  ).toEqual([]);
  expect(
    (await gc.scan()).observations.find((x) => x.assetId === active[0].cover_asset_id),
  ).toMatchObject({ outcome: 'candidate' });
  expect(await gc.inspect(system, active[0].cover_asset_id)).toMatchObject({
    assetId: active[0].cover_asset_id,
  });
  expect(
    (await pool.query("SELECT 1 FROM mio_asset_holders WHERE holder_type='home_example_cover'"))
      .rowCount,
  ).toBe(0);
});

it('publishes a regenerated WebP even if the old thumbnail row points to a missing key', async () => {
  const f = await fixture();
  const png = await sharp({ create: { width: 16, height: 8, channels: 3, background: 'blue' } })
    .png()
    .toBuffer();
  await f.pool.query('UPDATE mio_assets SET size_bytes=$1 WHERE id=$2', [png.length, f.ids[0]]);
  await f.pool.query(
    "INSERT INTO mio_asset_thumbnails(asset_id,owner_id,thumbnail_key,content_type,size_bytes,width,height) VALUES($1,$2,'dead','image/webp',42,480,240)",
    [f.ids[0], f.ownerId],
  );
  f.objects.head = async (key) => {
    if (key === 'dead') throw Object.assign(new Error('gone'), { statusCode: 404 });
    return { size: png.length, etag: 'source' };
  };
  f.objects.readImage = async () => png;
  f.objects.putImage = async (key, data, _format, digest) => ({
    key,
    contentType: 'image/webp',
    sizeBytes: data.length,
    etag: 'put',
    sha256: digest,
  });
  await f.enqueue();
  await runNextExample(f);
  expect(
    (
      await f.pool.query(
        'SELECT content_type FROM mio_home_examples e JOIN mio_assets a ON a.id=e.cover_asset_id',
      )
    ).rows,
  ).toEqual([{ content_type: 'image/webp' }]);
  expect(
    (await f.pool.query('SELECT 1 FROM mio_asset_thumbnails WHERE owner_id=$1', [system])).rowCount,
  ).toBe(0);
});

it('retains a retired drama while its claim runs and releases it after settlement', async () => {
  const f = await fixture();
  const { pool, ownerId } = f;
  const project = await f.drama();
  await pool.query(
    "INSERT INTO mio_drama_script_workspaces(project_id,owner_id,stage,text) VALUES($1,$2,'draft','剧本')",
    [project.id, ownerId],
  );
  await pool.query(
    "WITH style AS (INSERT INTO mio_visual_styles(owner_id,name,profile) VALUES($1,'风格','颜色') RETURNING id) UPDATE mio_drama_projects SET visual_style='custom:'||style.id::text FROM style WHERE mio_drama_projects.id=$2",
    [ownerId, project.id],
  );
  await enqueuePublish(pool, 'admin', 'drama', {
    userId: ownerId,
    projectId: project.id,
    expectedRevision: 0,
  });
  await runNextExample(f);
  const frozen = (
    await pool.query("SELECT example_project_id FROM mio_home_examples WHERE slot='drama'")
  ).rows[0].example_project_id;
  const job = (
    await pool.query(
      `INSERT INTO mio_home_example_jobs(kind,slot,actor_id,source_owner_id,source_project_id,example_revision,status)
 VALUES('claim_drama','drama',$1,$2,$3,1,'running') RETURNING id`,
      [f.otherId, system, frozen],
    )
  ).rows[0].id;
  await clearExample(pool, 'drama', 1);
  expect(await cleanupRetired(pool)).toBe(false);
  expect(
    (await pool.query('SELECT id FROM mio_drama_projects WHERE owner_id=$1', [system])).rows,
  ).toEqual([{ id: frozen }]);
  await pool.query("UPDATE mio_home_example_jobs SET status='succeeded' WHERE id=$1", [job]);
  expect(await cleanupRetired(pool)).toBe(true);
  for (const table of ['mio_visual_styles', 'mio_drama_projects', 'mio_drama_script_workspaces']) {
    expect((await pool.query(`SELECT 1 FROM ${table} WHERE owner_id=$1`, [system])).rowCount).toBe(
      0,
    );
    expect((await pool.query(`SELECT 1 FROM ${table} WHERE owner_id=$1`, [ownerId])).rowCount).toBe(
      1,
    );
  }
});
