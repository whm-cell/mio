import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { expect, it, vi } from 'vitest';
import { canvasFixture, document, node } from './fixture.ts';

function observeTransactions(pool: Pool) {
  const transactions: { sql: unknown; values: unknown }[][] = [];
  const connect = pool.connect.bind(pool);
  const intercept = vi.spyOn(pool, 'connect').mockImplementation(((...args: unknown[]) => {
    const reply = Reflect.apply(connect, pool, args);
    // Pool.query checks out the connection through the callback overload. A transaction awaits connect().
    if (args.length !== 0) return reply;
    return (reply as Promise<PoolClient>).then((client) => {
      const statements: (typeof transactions)[number] = [];
      transactions.push(statements);
      const { query, release } = client;
      client.query = ((...queryArgs: unknown[]) => {
        statements.push({ sql: queryArgs[0], values: queryArgs[1] });
        return Reflect.apply(query, client, queryArgs);
      }) as typeof client.query;
      client.release = (error) => {
        client.query = query;
        client.release = release;
        release.call(client, error);
      };
      return client;
    });
  }) as typeof pool.connect);
  return {
    statementsFor(requestId: string) {
      const matching = transactions.filter((statements) =>
        statements.some(
          ({ sql, values }) =>
            typeof sql === 'string' &&
            sql.includes('FROM mio_canvas_requests') &&
            Array.isArray(values) &&
            values[2] === requestId,
        ),
      );
      expect(matching).toHaveLength(1);
      const statements = matching[0]!.map(({ sql }) => sql);
      expect(statements[0]).toBe('BEGIN');
      expect(statements.at(-1)).toBe('COMMIT');
      return statements;
    },
    restore: () => intercept.mockRestore(),
  };
}

it('saves 2,400 separate upload positions at the record limit with a constant number of SQL statements', async () => {
  const f = await canvasFixture();
  await f.store.operations.close();
  const small = await f.project();
  const { firstCanvasId } = await f.project();
  const { rows } = await f.pool.query<{ id: string }>(
    `WITH ids AS (SELECT gen_random_uuid() AS id FROM generate_series(1,2402))
      INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
      SELECT id,$1,'image.png','image/png',42,'mio/staging/'||id,'mio/raw/'||id||'/scale','ready',now() FROM ids
      RETURNING id`,
    [f.ownerId],
  );
  const observation = observeTransactions(f.store.pool);
  const save = async (canvasId: string, assets: readonly { id: string }[]) => {
    const requestId = randomUUID();
    const response = await f.request('canvases/' + canvasId, 'PATCH', {
      requestId,
      baseRevision: 0,
      document: document(
        assets.map(({ id }, index) => node('image-' + index, 'image', { assetId: id })),
      ),
    });
    expect(response.status, await response.text()).toBe(200);
    return observation.statementsFor(requestId);
  };
  try {
    const smallStatements = await save(small.firstCanvasId, rows.slice(0, 2));
    const start = performance.now();
    const statements = await save(firstCanvasId, rows.slice(2));
    const elapsedMs = Math.round(performance.now() - start);
    expect(statements).toHaveLength(smallStatements.length);
    const held = statements.findIndex(
      (sql) => typeof sql === 'string' && sql.includes('INSERT INTO mio_asset_holders'),
    );
    const released = statements.findIndex(
      (sql) => typeof sql === 'string' && sql.includes('DELETE FROM mio_asset_holders h'),
    );
    const bootstrapHandoff = statements.findIndex(
      (sql) =>
        typeof sql === 'string' &&
        sql.includes('DELETE FROM mio_asset_holders h') &&
        sql.includes("h.holder_type='asset'"),
    );
    expect(held).toBeGreaterThan(0);
    expect(released).toBeGreaterThan(held);
    expect(bootstrapHandoff).toBeGreaterThan(released);
    const { rows: persisted } = await f.pool.query<{
      database: string;
      revision: number;
      records: number;
      positions: number;
      holds: number;
      held_positions: number;
    }>(
      `SELECT current_database() AS database,c.revision,jsonb_array_length(c.document->'records') AS records,
        (SELECT count(*)::int FROM mio_canvas_inputs i
          WHERE i.owner_id=c.owner_id AND i.canvas_id=c.id) AS positions,
        (SELECT count(*)::int FROM mio_asset_holders h
          WHERE h.owner_id=c.owner_id AND h.holder_type='canvas:'||c.id::text) AS holds,
        (SELECT count(*)::int FROM mio_canvas_inputs i JOIN mio_asset_holders h
          ON h.owner_id=i.owner_id AND h.holder_type='canvas:'||i.canvas_id::text
            AND h.holder_id=i.position_id AND h.asset_id=i.asset_id
          WHERE i.owner_id=c.owner_id AND i.canvas_id=c.id) AS held_positions
       FROM mio_canvases c WHERE c.owner_id=$1 AND c.id=$2`,
      [f.ownerId, firstCanvasId],
    );
    expect(persisted).toEqual([
      {
        database: expect.any(String),
        revision: 1,
        records: 2400,
        positions: 2400,
        holds: 2400,
        held_positions: 2400,
      },
    ]);
    expect(
      (
        await f.pool.query(
          "SELECT id FROM mio_assets a JOIN mio_asset_holders h ON h.asset_id=a.id AND h.owner_id=a.owner_id WHERE a.owner_id=$1 AND h.holder_type='asset'",
          [f.ownerId],
        )
      ).rowCount,
    ).toBe(0);
    process.stdout.write(
      JSON.stringify({
        database: persisted[0]!.database,
        smallPositions: 2,
        smallStatements: smallStatements.length,
        positions: 2400,
        statements: statements.length,
        elapsedMs,
      }) + '\n',
    );
  } finally {
    observation.restore();
  }
}, 30000);

it('rolls back the whole document on a claimed material source and releases only the edited positions on retry', async () => {
  const f = await canvasFixture();
  const { firstCanvasId } = await f.project();
  const path = 'canvases/' + firstCanvasId;
  const original = await f.asset();
  const replacement = await f.asset();
  const source = await f.asset();
  const materialId = randomUUID();
  await f.pool.query(
    `WITH groups AS (
      INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,upstream_scope,group_type,name,auth_status,state)
      VALUES($1,$2,'onelink',$3,'onelink-volc-ark','aigc','素材分组','not_applicable','ready')
      RETURNING id,owner_id
    )
    INSERT INTO mio_materials(id,owner_id,provider_type,group_id,source_asset_id,upstream_asset_id,asset_type,name,state,registration_credential_version)
    SELECT $4,owner_id,'onelink',id,$5,'asset-claimed-source','image','素材','active',1 FROM groups`,
    [randomUUID(), f.ownerId, randomUUID(), materialId, source],
  );
  const initial = document([
    node('updated', 'image', { assetId: original }),
    node('retained', 'image', { assetId: original }),
    node('removed', 'image'),
  ]);
  const patch = (body: unknown) => f.request(path, 'PATCH', body);
  expect(
    (await patch({ requestId: randomUUID(), baseRevision: 0, document: initial })).status,
  ).toBe(200);
  expect(
    (
      await f.request(path + '/nodes/removed/results', 'POST', {
        requestId: randomUUID(),
        expectedOutputVersion: 0,
        assetId: original,
      })
    ).status,
  ).toBe(201);
  const readCanvas = async () => (await f.request(path)).json();
  const old = await readCanvas();
  const queryHolds = () =>
    f.pool.query<{ holder_id: string; asset_id: string }>(
      'SELECT holder_id,asset_id FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2 ORDER BY holder_id',
      [f.ownerId, 'canvas:' + firstCanvasId],
    );
  const before = (await queryHolds()).rows;
  expect(before).toHaveLength(3);

  await f.pool.query(
    `INSERT INTO mio_asset_gc_objects(object_key,owner_id,state)
      SELECT raw_key,owner_id,'pending' FROM mio_assets WHERE id=$1
      ON CONFLICT(object_key) DO UPDATE SET state='pending'`,
    [source],
  );
  const edited = document([
    node('updated', 'image', { assetId: replacement }),
    node('retained', 'image', { assetId: original }),
    node('new', 'image', { materialId }),
  ]);
  const input = { requestId: randomUUID(), baseRevision: 1, document: edited };
  const rejected = await patch(input);
  expect(rejected.status).toBe(404);
  expect(await rejected.json()).toMatchObject({ error: { code: 'ASSET_NOT_FOUND' } });
  expect(await readCanvas()).toEqual(old);
  expect((await queryHolds()).rows).toEqual(before);
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM mio_asset_holders WHERE owner_id=$1 AND asset_id=$2 AND holder_type='asset'",
        [f.ownerId, replacement],
      )
    ).rowCount,
  ).toBe(1);

  await f.pool.query(
    "UPDATE mio_asset_gc_objects SET state='retained' WHERE object_key=(SELECT raw_key FROM mio_assets WHERE id=$1)",
    [source],
  );
  expect((await patch(input)).status).toBe(200);
  expect(await readCanvas()).toMatchObject({ revision: 2, document: edited });
  expect((await f.request(path + '/nodes/removed/results')).status).toBe(404);
  expect((await queryHolds()).rows.map(({ asset_id }) => asset_id).sort()).toEqual(
    [original, replacement, source].sort(),
  );
  expect(
    (
      await f.pool.query(
        `SELECT i.node_id,h.asset_id FROM mio_canvas_inputs i JOIN mio_asset_holders h
      ON h.owner_id=i.owner_id AND h.holder_type='canvas:'||i.canvas_id::text AND h.holder_id=i.position_id
      WHERE i.canvas_id=$1 ORDER BY i.node_id`,
        [firstCanvasId],
      )
    ).rows,
  ).toEqual([
    { node_id: 'new', asset_id: source },
    { node_id: 'retained', asset_id: original },
    { node_id: 'updated', asset_id: replacement },
  ]);
});
