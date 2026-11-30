import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Pool } from 'pg';
import { it, expect, onTestFinished, vi } from 'vitest';
import { authDatabase } from '../support/auth-database.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { personalLibrarySchemaSQL } from '../../src/asset-library/personal-schema.ts';
import { createHistoryStore } from '../../src/asset-library/history.ts';
import { createPersonalFolders } from '../../src/asset-library/personal-folders.ts';
import { createRecycleLifecycle } from '../../src/asset-library/recycle-lifecycle.ts';
import { createRecycleLifecycleHandler } from '../../src/asset-library/recycle-lifecycle-http.ts';
import { registerLibraryOutput } from '../../src/asset-library/store.ts';

const owner = 'lifecycle-owner';
async function fixture(personalEnabled = true) {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.url });
  await pool.query(assetSchemaSQL);
  await pool.query(assetLibrarySchemaSQL);
  if (personalEnabled) await pool.query(personalLibrarySchemaSQL);
  const history = await createHistoryStore(db.url, 'lifecycle-test-secret', {
    downloadUrl: vi.fn(() => 'https://fixture.invalid/raw'),
  });
  const personal = personalEnabled
    ? await createPersonalFolders(db.url, 'lifecycle-test-secret', true)
    : undefined;
  const lifecycle = await createRecycleLifecycle(db.url, personalEnabled, true);
  onTestFinished(async () => {
    await lifecycle.close();
    await personal?.close();
    await history.close();
    await pool.end();
    await db.close();
  });
  async function seed() {
    const assetId = randomUUID(),
      task = randomUUID();
    await pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
      VALUES($1,$2,'source.png','image/png',5,$3,$4,'ready',clock_timestamp())`,
      [assetId, owner, 'staging/' + assetId, 'raw/' + assetId],
    );
    const input = {
      ownerId: owner,
      sourceKind: 'image',
      businessTaskId: task,
      outputIndex: 0,
      assetId,
      completedAt: new Date(),
      displayName: 'source.png',
      mediaType: 'image' as const,
      sourceSnapshot: { sourceName: 'fixture' },
    };
    const client = await pool.connect();
    let result;
    try {
      result = await registerLibraryOutput(client, input);
    } finally {
      client.release();
    }
    return { assetId, historyId: result.historyId!, input };
  }
  async function remove(historyId: string) {
    return (await history.remove(owner, randomUUID(), [{ historyId, revision: '0' }])).items[0]!;
  }
  return { db, pool, history, personal, lifecycle, seed, remove };
}

it('purges exact logical positions, retains other copies/works and blocks delayed history resurrection', async () => {
  const f = await fixture(),
    source = await f.seed();
  const copy = (await f.personal!.save(owner, randomUUID(), null, [source.historyId])).items[0]!;
  await f.pool.query(
    `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
    VALUES($1,$2,$3,'canvas-result','canvas','result')`,
    [randomUUID(), owner, source.assetId],
  );
  const raw = (await f.pool.query('SELECT * FROM mio_assets ORDER BY id')).rows;
  const batch = await f.remove(source.historyId),
    req = randomUUID();
  const result = await f.lifecycle.purge(owner, req, [batch.batchId]);
  expect(await f.lifecycle.purge(owner, req, [batch.batchId])).toEqual(result);
  expect(result.physicalDeletion).toBe(false);
  await expect(f.lifecycle.purge(owner, req, [randomUUID()])).rejects.toMatchObject({
    code: 'REQUEST_CONFLICT',
  });
  await expect(
    f.history.restoreHistory(owner, randomUUID(), [batch.batchId]),
  ).rejects.toMatchObject({ code: 'RECYCLE_CONFLICT' });
  const client = await f.pool.connect();
  try {
    expect((await registerLibraryOutput(client, source.input)).historyId).toBeNull();
  } finally {
    client.release();
  }
  expect((await f.history.listRecycle(owner, { limit: 100 })).items).toHaveLength(0);
  const cb = (
    await f.personal!.remove(owner, randomUUID(), [
      { kind: 'file', libraryItemId: copy.libraryItemId, revision: copy.revision },
    ])
  ).items[0]!;
  await f.lifecycle.purge(owner, randomUUID(), [cb.batchId]);
  expect((await f.pool.query('SELECT consumer_kind FROM mio_library_references')).rows).toEqual([
    { consumer_kind: 'canvas-result' },
  ]);
  expect((await f.pool.query('SELECT * FROM mio_assets ORDER BY id')).rows).toEqual(raw);
});

it('freezes all pages once, survives service restart and excludes later deletion', async () => {
  const f = await fixture(),
    a = await f.seed(),
    b = await f.seed();
  const first = await f.remove(a.historyId),
    req = randomUUID();
  const op = await f.lifecycle.empty(owner, req);
  expect(op.totalCount).toBe(1);
  expect(op.state).toBe('pending');
  expect((await f.lifecycle.empty(owner, req)).operationId).toBe(op.operationId);
  await expect(
    f.history.restoreHistory(owner, randomUUID(), [first.batchId]),
  ).rejects.toMatchObject({ code: 'RECYCLE_CONFLICT' });
  const later = await f.remove(b.historyId);
  const restarted = await createRecycleLifecycle(f.db.url, true, true);
  try {
    await Promise.all([f.lifecycle.sweep(), restarted.sweep()]);
    const done = await restarted.operation(owner, op.operationId);
    expect(done).toMatchObject({
      state: 'succeeded',
      totalCount: 1,
      processedCount: 1,
      failedCount: 0,
      physicalDeletion: false,
    });
    expect(
      (await f.history.listRecycle(owner, { limit: 100 })).items.map((i) => i.batchId),
    ).toEqual([later.batchId]);
    await expect(restarted.operation('other', op.operationId)).rejects.toMatchObject({
      code: 'OPERATION_NOT_FOUND',
    });
    expect((await restarted.empty(owner, req)).totalCount).toBe(1);
  } finally {
    await restarted.close();
  }
});

it('expires at the database 30-day boundary and preserves an earlier separately deleted child', async () => {
  const f = await fixture(),
    source = await f.seed();
  const folder = await f.personal!.create(owner, randomUUID(), null, 'Parent');
  const copy = (await f.personal!.save(owner, randomUUID(), folder.folderId, [source.historyId]))
    .items[0]!;
  const early = (
    await f.personal!.remove(owner, randomUUID(), [
      { kind: 'file', libraryItemId: copy.libraryItemId, revision: copy.revision },
    ])
  ).items[0]!;
  const parent = (
    await f.personal!.remove(owner, randomUUID(), [
      { kind: 'folder', folderId: folder.folderId, revision: folder.revision },
    ])
  ).items[0]!;
  await f.lifecycle.purge(owner, randomUUID(), [parent.batchId]);
  expect((await f.personal!.listNodes(owner, null, 100)).items).toHaveLength(0);
  const restored = await f.history.restoreHistory(owner, randomUUID(), [early.batchId]);
  expect(restored.items[0]).toMatchObject({
    fallbackToRoot: true,
    libraryItemId: copy.libraryItemId,
  });
  const batch = await f.remove(source.historyId);
  async function age(days: number) {
    // Separate parameterized statements share the exact batch stamp.
    await f.pool.query(
      `WITH t AS (SELECT clock_timestamp()-($2::integer*interval '1 day') AS at)
      UPDATE mio_library_recycle_batches SET deleted_at=t.at,expires_at=t.at+interval '30 days' FROM t WHERE id=$1`,
      [batch.batchId, days],
    );
    await f.pool.query(
      'UPDATE mio_library_history SET deleted_at=(SELECT deleted_at FROM mio_library_recycle_batches WHERE id=$2) WHERE id=$1',
      [source.historyId, batch.batchId],
    );
  }
  await age(29);
  await f.lifecycle.sweep();
  expect(
    (
      await f.pool.query('SELECT state FROM mio_library_recycle_batches WHERE id=$1', [
        batch.batchId,
      ])
    ).rows[0].state,
  ).toBe('open');
  await age(30);
  await f.lifecycle.sweep();
  expect(
    (
      await f.pool.query('SELECT state FROM mio_library_recycle_batches WHERE id=$1', [
        batch.batchId,
      ])
    ).rows[0].state,
  ).toBe('expired');
  await expect(
    f.history.restoreHistory(owner, randomUUID(), [batch.batchId]),
  ).rejects.toMatchObject({ code: 'RECYCLE_CONFLICT' });
});

it('rolls back a mixed invalid purge and restores/purges mutually exclusively', async () => {
  const f = await fixture(false),
    a = await f.seed(),
    batch = await f.remove(a.historyId);
  await expect(
    f.lifecycle.purge(owner, randomUUID(), [batch.batchId, randomUUID()]),
  ).rejects.toMatchObject({ code: 'RECYCLE_NOT_FOUND' });
  expect((await f.pool.query('SELECT * FROM mio_library_history_tombstones')).rowCount).toBe(0);
  const race = await Promise.allSettled([
    f.lifecycle.purge(owner, randomUUID(), [batch.batchId]),
    f.history.restoreHistory(owner, randomUUID(), [batch.batchId]),
  ]);
  expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(race.filter((r) => r.status === 'rejected')).toHaveLength(1);
});

it('records a failed frozen member without partial release and recovers after repair', async () => {
  const f = await fixture(),
    a = await f.seed();
  const copy = (await f.personal!.save(owner, randomUUID(), null, [a.historyId])).items[0]!;
  await f.personal!.remove(owner, randomUUID(), [
    { kind: 'file', libraryItemId: copy.libraryItemId, revision: copy.revision },
  ]);
  const op = await f.lifecycle.empty(owner, randomUUID());
  await f.pool.query("UPDATE mio_personal_recycle_items SET name='broken'");
  const refs = (await f.pool.query('SELECT * FROM mio_library_references ORDER BY id')).rows;
  await f.lifecycle.sweep();
  expect(await f.lifecycle.operation(owner, op.operationId)).toMatchObject({
    state: 'processing',
    processedCount: 0,
    failedCount: 1,
  });
  expect((await f.pool.query('SELECT * FROM mio_library_references ORDER BY id')).rows).toEqual(
    refs,
  );
  await f.pool.query(
    'UPDATE mio_personal_recycle_items m SET name=i.name FROM mio_personal_items i WHERE i.id=m.item_id',
  );
  await f.pool.query('UPDATE mio_recycle_operation_batches SET retry_at=NULL');
  await f.lifecycle.sweep();
  expect(await f.lifecycle.operation(owner, op.operationId)).toMatchObject({
    state: 'succeeded',
    processedCount: 1,
    failedCount: 0,
  });
  // Re-running additive migrations must accept and retain terminal batches.
  await f.pool.query(assetLibrarySchemaSQL);
  await f.pool.query(personalLibrarySchemaSQL);
  expect(await f.lifecycle.operation(owner, op.operationId)).toMatchObject({ state: 'succeeded' });
});

it('authenticates lifecycle HTTP, freezes with 202 and isolates owner status reads', async () => {
  const f = await fixture(),
    source = await f.seed();
  await f.remove(source.historyId);
  const origin = 'http://lifecycle.test';
  let session = 'one';
  const server = createServer(
    createRecycleLifecycleHandler(
      f.lifecycle,
      async (headers) =>
        headers.get('cookie')
          ? { userId: headers.get('cookie') === 'owner' ? owner : 'other', sessionId: session }
          : null,
      [origin],
    ),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('port');
  const base = `http://127.0.0.1:${address.port}`;
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(base + path, {
      method: 'POST',
      headers: { origin, cookie: 'owner', 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  expect(
    (await post('/api/v1/recycle-bin/empty', { requestId: randomUUID() }, { cookie: '' })).status,
  ).toBe(401);
  expect(
    (
      await post(
        '/api/v1/recycle-bin/empty',
        { requestId: randomUUID() },
        { origin: 'https://evil.invalid' },
      )
    ).status,
  ).toBe(403);
  expect(
    (await post('/api/v1/recycle-bin/empty', { requestId: randomUUID(), ownerId: 'other' })).status,
  ).toBe(400);
  const res = await post('/api/v1/recycle-bin/empty', { requestId: randomUUID() });
  expect(res.status).toBe(202);
  const op = (await res.json()) as { operationId: string };
  expect(
    (await fetch(base + '/api/v1/operations/' + op.operationId, { headers: { cookie: 'other' } }))
      .status,
  ).toBe(404);
  await f.lifecycle.sweep();
  const done = await fetch(base + '/api/v1/operations/' + op.operationId, {
    headers: { cookie: 'owner' },
  });
  expect(done.headers.get('cache-control')).toContain('no-store');
  expect(await done.json()).toMatchObject({ state: 'succeeded', processedCount: 1 });
  session = 'two';
});
