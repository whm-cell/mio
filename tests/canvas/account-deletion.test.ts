import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createAccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { releaseDeletedAccountHolds } from '../../src/assets/account-deletion.ts';
import { checkCanvasSchema, migrateCanvasSchema } from '../../src/canvas/schema.ts';
import { canvasTables } from '../../src/canvas/tables.ts';
import { canvasFixture, document, node } from './fixture.ts';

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
