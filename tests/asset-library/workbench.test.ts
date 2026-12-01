import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { expect, it, vi } from 'vitest';
import { libraryFixture } from './fixture.ts';

const path = '/api/v1/asset-history';
const source = 'workbench';
const imageFilter = 'source=workbench&mediaType=image';

it('binds the history cursor to source and clears only the selected workbench tab into independent batches', async () => {
  const f = await libraryFixture();
  const context = { contextType: source } as const;
  const taskId = randomUUID();
  const first = await f.history({ context, businessTaskId: taskId, outputIndex: 0 });
  const second = await f.history({ context, businessTaskId: taskId, outputIndex: 1 });
  const otherTab = await f.history({
    context,
    mediaType: 'video',
    assetId: await f.asset(f.ownerId, 'video/mp4'),
  });
  const audioTab = await f.history({
    context,
    mediaType: 'audio',
    assetId: await f.asset(f.ownerId, 'audio/mpeg'),
  });
  const canvas = await f.history({
    context: { projectId: randomUUID(), contextType: 'canvas', contextId: randomUUID() },
  });
  const drama = await f.history({
    context: { projectId: randomUUID(), contextType: 'drama_shot', contextId: randomUUID() },
  });
  const other = await f.history({ context, ownerId: f.otherId });
  const personal = await f.store.personal.save(f.ownerId, {
    requestId: randomUUID(),
    targetFolderId: null,
    sources: [{ kind: 'generation_history', historyId: first.historyId }],
  });
  const firstPage = await f.call(`${path}?${imageFilter}&limit=1`);
  expect(firstPage.status).toBe(200);
  const { items, nextCursor } = await firstPage.json();
  expect(items).toMatchObject([{ historyId: second.historyId, taskId, outputIndex: 1 }]);
  const secondPage = await f.call(`${path}?${imageFilter}&limit=1&cursor=${nextCursor}`);
  expect(await secondPage.json()).toMatchObject({
    items: [{ historyId: first.historyId, taskId, outputIndex: 0 }],
    nextCursor: null,
  });
  const { source: cursorSource, ...oldCursor } = JSON.parse(
    Buffer.from(nextCursor, 'base64url').toString(),
  );
  expect(cursorSource).toBe(source);
  for (const query of [
    `mediaType=image&cursor=${nextCursor}`,
    `${imageFilter}&cursor=${Buffer.from(JSON.stringify(oldCursor)).toString('base64url')}`,
    'source=canvas',
    'source=workbench&source=workbench',
  ]) {
    const rejected = await f.call(`${path}?${query}`);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: { code: 'QUERY_INVALID' } });
  }

  const thumbnail = await f.call('/api/v1/assets/resolve', {
    historyId: first.historyId,
    assetIds: [first.input.assetId],
  });
  expect(thumbnail.status).toBe(200);
  expect(await thumbnail.json()).toMatchObject({
    assets: [{ assetId: first.input.assetId, available: false }],
  });
  const clear = { source, mediaType: 'image', requestId: randomUUID() };
  const cleared = await f.call(`${path}/clear`, clear);
  expect(cleared.status).toBe(200);
  expect(await cleared.json()).toEqual({ clearedCount: 2 });
  expect(await f.call(`${path}/clear`, clear).then((r) => r.json())).toEqual({ clearedCount: 2 });
  const conflict = await f.call(`${path}/clear`, { ...clear, mediaType: 'video' });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_CONFLICT' } });
  expect(
    await f.call(`${path}/clear`, { ...clear, requestId: randomUUID() }).then((r) => r.json()),
  ).toEqual({ clearedCount: 0 });
  expect(await f.call(`${path}?${imageFilter}`).then((r) => r.json())).toEqual({
    items: [],
    nextCursor: null,
  });
  const batches = await f.call('/api/v1/recycle-bin').then((r) => r.json());
  expect(batches.items).toHaveLength(2);
  expect(new Set(batches.items.map((entry: { rootId: string }) => entry.rootId))).toEqual(
    new Set([first.historyId, second.historyId]),
  );
  const { rows } = await f.pool.query<{ id: string; state: string }>(
    'SELECT id,state FROM mio_asset_history WHERE state=$1',
    ['active'],
  );
  expect(new Set(rows.map(({ id }) => id))).toEqual(
    new Set([canvas, drama, otherTab, audioTab, other].map(({ historyId }) => historyId)),
  );
  expect((await f.pool.query('SELECT id,state FROM mio_personal_items')).rows).toEqual([
    { id: personal.items[0]!.libraryItemId, state: 'active' },
  ]);
  for (const [index, batch] of batches.items.entries()) {
    const restored = await f.call('/api/v1/recycle-bin/restores', {
      requestId: randomUUID(),
      batchIds: [batch.recycleBatchId],
    });
    expect(restored.status).toBe(200);
    expect((await f.call(`${path}?${imageFilter}`).then((r) => r.json())).items).toHaveLength(
      index + 1,
    );
  }
});

it('clears 3,000 independent outputs and 750 reused references under the production statement timeout', async () => {
  const f = await libraryFixture();
  const client = await f.pool.connect();
  await client.query("SET statement_timeout='5s'");
  const observed = vi.spyOn(client, 'query');
  client.release();
  const clear = () =>
    f.call(`${path}/clear`, {
      source,
      mediaType: 'image',
      requestId: randomUUID(),
    });
  expect(await clear().then((r) => r.json())).toEqual({ clearedCount: 0 });
  const actualSql = observed.mock.calls.find(
    ([sql]) => typeof sql === 'string' && sql.includes('batch_holds AS'),
  )?.[0] as string | undefined;
  observed.mockRestore();
  expect(actualSql).toBeTypeOf('string');

  await f.transaction(async (tx) => {
    await tx.query(`CREATE TEMP TABLE w1_inputs ON COMMIT DROP AS
      SELECT i,gen_random_uuid() AS id FROM generate_series(1,750) i;
      CREATE TEMP TABLE w1_outputs ON COMMIT DROP AS
      SELECT g, i.id AS input_id, gen_random_uuid() AS asset_id, gen_random_uuid() AS history_id
      FROM w1_inputs i CROSS JOIN LATERAL generate_series((i.i-1)*4+1,i.i*4) g`);
    await tx.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,
      state,source_etag,expires_at,asset_kind)
      SELECT id,$1,'reference.png','image/png',80000+i,'mio/staging/'||id,'mio/raw/'||id||'/'||id,
        'ready','fixture-etag',now(),'original' FROM w1_inputs
      UNION ALL
      SELECT asset_id,$1,'output.png','image/png',250000+g,'fixture/'||asset_id,'mio/derived/'||asset_id||'/output.png',
        'ready',NULL,now(),'derived' FROM w1_outputs`,
      [f.ownerId],
    );
    await tx.query(
      `INSERT INTO mio_asset_history(id,owner_id,producer_kind,business_task_id,output_index,asset_id,
      media_type,completed_at,display_name,source_snapshot,context_type)
      SELECT history_id,$1,'image','load-'||(g-1)/4,(g-1)%4,asset_id,'image',
        statement_timestamp()-g*interval '1 second','output.png',
        jsonb_build_object('modelRef','fixture','parameters',jsonb_build_object('prompt','rehearsal',
          'operation','edit','n',4,'imageAssetIds',ARRAY[input_id])),
        'workbench' FROM w1_outputs`,
      [f.ownerId],
    );
    await tx.query(
      `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
      SELECT $1,asset_id,'history',history_id::text FROM w1_outputs
      UNION ALL SELECT $1,input_id,'history_input',history_id::text FROM w1_outputs`,
      [f.ownerId],
    );
    await tx.query("DELETE FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='asset'", [
      f.ownerId,
    ]);
  });
  await f.pool.query('ANALYZE mio_asset_history; ANALYZE mio_asset_holders; ANALYZE mio_assets');
  const usage = async () =>
    (
      await f.pool.query(
        'SELECT used_bytes,object_count FROM mio_storage_usage WHERE owner_id=$1',
        [f.ownerId],
      )
    ).rows[0];
  const before = await usage();
  expect(before.object_count).toBe('3750');

  const measured = await f.pool.connect();
  let analysis: Record<string, unknown>;
  try {
    await measured.query('BEGIN');
    expect((await measured.query('SHOW statement_timeout')).rows[0].statement_timeout).toBe('5s');
    const explain = await measured.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + actualSql!, [
      f.ownerId,
      'image',
    ]);
    analysis = explain.rows[0]['QUERY PLAN'][0];
  } finally {
    await measured.query('ROLLBACK');
    measured.release();
  }
  expect(analysis['Execution Time']).toBeLessThan(5000);
  expect(analysis.Triggers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ 'Trigger Name': 'mio_storage_holder_changed', Calls: 6000 }),
    ]),
  );
  const start = performance.now();
  const result = await clear();
  const elapsedMs = performance.now() - start;
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ clearedCount: 3000 });
  expect(await usage()).toEqual(before);
  expect(
    (
      await f.pool.query(
        `SELECT holder_type,count(*)::int AS count FROM mio_asset_holders WHERE owner_id=$1
     GROUP BY holder_type ORDER BY holder_type`,
        [f.ownerId],
      )
    ).rows,
  ).toEqual([
    { holder_type: 'history_input', count: 3000 },
    { holder_type: 'recycle_batch', count: 3000 },
  ]);
  process.stdout.write(
    'W1 clear performance ' +
      JSON.stringify({
        timeout: '5s',
        elapsedMs,
        outputs: 3000,
        references: 750,
        usage: before,
        analysis,
      }) +
      '\n',
  );
}, 20000);
