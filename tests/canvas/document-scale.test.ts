import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { expect, it, vi } from 'vitest';
import { canvasFixture, document, node } from './fixture.ts';

it('saves 2,400 separate upload positions in one revision at the documented record limit', async () => {
  const f = await canvasFixture();
  const { firstCanvasId } = await f.project();
  const { rows } = await f.pool.query<{ id: string }>(
    `WITH ids AS (SELECT gen_random_uuid() AS id FROM generate_series(1,2400))
      INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
      SELECT id,$1,'image.png','image/png',42,'mio/staging/'||id,'mio/raw/'||id||'/scale','ready',now() FROM ids
      RETURNING id`,
    [f.ownerId],
  );
  let statements = 0;
  const countQueries = (client: PoolClient) => {
    const query = client.query.bind(client);
    const spy = vi.spyOn(client, 'query');
    spy.mockImplementation(((...args: unknown[]) => {
      statements++;
      return Reflect.apply(query, client, args);
    }) as typeof client.query);
    f.store.pool.once('release', () => spy.mockRestore());
  };
  f.store.pool.once('acquire', countQueries);
  const start = performance.now();
  const response = await f.request('canvases/' + firstCanvasId, 'PATCH', {
    requestId: randomUUID(),
    baseRevision: 0,
    document: document(
      rows.map(({ id }, index) => node('image-' + index, 'image', { assetId: id })),
    ),
  });
  const elapsedMs = Math.round(performance.now() - start);
  const identity = (
    await f.pool.query<{ database: string }>('SELECT current_database() AS database')
  ).rows[0]!;
  process.stdout.write(
    JSON.stringify({ database: identity.database, positions: rows.length, statements, elapsedMs }) +
      '\n',
  );
  expect(response.status, await response.text()).toBe(200);
  expect(
    (
      await f.pool.query(
        'SELECT count(*)::int AS count FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2',
        [f.ownerId, 'canvas:' + firstCanvasId],
      )
    ).rows[0]?.count,
  ).toBe(2400);
}, 30000);
