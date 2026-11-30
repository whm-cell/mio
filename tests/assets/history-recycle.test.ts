import { createHmac, randomUUID } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { createHistoryStore } from '../../src/asset-library/history.ts';
import { createRecycleHandler } from '../../src/asset-library/recycle-http.ts';
import { readRecycleExpiryBacklog } from '../../src/asset-library/history-recycle.ts';
import { personalLibrarySchemaSQL } from '../../src/asset-library/personal-schema.ts';
import { materialSchemaSQL } from '../../src/materials/schema.ts';
import { authDatabase } from '../support/auth-database.ts';

const owner = 'recycle-owner';
const secret = 'isolated-history-recycle-secret';

async function fixture() {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.observerURL, statement_timeout: 6000 });
  const resources: { history?: Awaited<ReturnType<typeof createHistoryStore>> } = {};
  onTestFinished(async () => {
    try {
      await resources.history?.close();
    } finally {
      try {
        await pool.end();
      } finally {
        await database.close();
      }
    }
  });
  await pool.query(assetSchemaSQL);
  await pool.query(assetLibrarySchemaSQL);
  const objects = {
    downloadUrl: vi.fn((key: string) => 'https://isolated.invalid/' + encodeURIComponent(key)),
  };
  const history = await createHistoryStore(database.url, secret, objects);
  resources.history = history;
  return { database, pool, history, objects };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

type HistoryRow = { assetId: string; outputId: string; historyId: string };
type Batch = HistoryRow & { batchId: string };

async function asset(f: Fixture, actor = owner) {
  const id = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at)
    VALUES($1,$2,'original.png','image/png',123,$3,$4,'ready','frozen-etag',clock_timestamp())`,
    [id, actor, 'stage/' + id, 'raw/' + id],
  );
  return id;
}

async function historyRow(
  f: Fixture,
  options: {
    actor?: string;
    assetId?: string;
    historyId?: string;
    outputId?: string;
    completedAt?: string | null;
    sourceSnapshot?: unknown;
  } = {},
): Promise<HistoryRow> {
  const actor = options.actor ?? owner;
  const assetId = options.assetId ?? (await asset(f, actor));
  const outputId = options.outputId ?? randomUUID(),
    historyId = options.historyId ?? randomUUID();
  const completedAt =
    options.completedAt === undefined ? '2026-01-01T00:00:00.123456Z' : options.completedAt;
  await f.pool.query(
    `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id,completed_at)
    VALUES($1,$2,'image',$3,0,$4,$5)`,
    [outputId, actor, randomUUID(), assetId, completedAt],
  );
  await f.pool.query(
    `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,completed_at,source_snapshot)
    VALUES($1,$2,$3,$4,'original.png','image',$5,$6::jsonb)`,
    [
      historyId,
      actor,
      outputId,
      assetId,
      completedAt,
      JSON.stringify(options.sourceSnapshot ?? {}),
    ],
  );
  return { assetId, outputId, historyId };
}

async function batch(
  f: Fixture,
  h: HistoryRow,
  options: { actor?: string; batchId?: string; deletedAt?: string } = {},
): Promise<Batch> {
  const batchId = options.batchId ?? randomUUID();
  await f.pool.query(
    `WITH stamp AS (SELECT coalesce($3::timestamptz,clock_timestamp()-interval '1 day') AS at)
    UPDATE mio_library_history SET deleted_at=stamp.at FROM stamp WHERE id=$1 AND owner_id=$2`,
    [h.historyId, options.actor ?? owner, options.deletedAt ?? null],
  );
  await f.pool.query(
    `INSERT INTO mio_library_recycle_batches(id,owner_id,history_id,state,deleted_at,expires_at)
    SELECT $1,owner_id,id,'open',deleted_at,deleted_at+interval '30 days' FROM mio_library_history WHERE id=$2`,
    [batchId, h.historyId],
  );
  return { ...h, batchId };
}
async function deletedHistory(
  f: Fixture,
  options: Parameters<typeof historyRow>[1] & Parameters<typeof batch>[2] = {},
) {
  return batch(f, await historyRow(f, options), options);
}

it('reports only overdue open batches using database time without modifying them', async () => {
  const f = await fixture();
  const due = await deletedHistory(f, { deletedAt: '2020-01-01T00:00:00Z' });
  await deletedHistory(f);
  const before = await f.pool.query('SELECT id,state FROM mio_library_recycle_batches ORDER BY id');
  const report = await readRecycleExpiryBacklog(f.pool);
  expect(report.items).toEqual([
    { kind: 'file', count: 0, oldestExpiresAt: null },
    { kind: 'folder', count: 0, oldestExpiresAt: null },
    { kind: 'history', count: 1, oldestExpiresAt: '2020-01-31T00:00:00.000Z' },
  ]);
  expect(Date.parse(report.asOf)).toBeGreaterThan(Date.parse('2020-01-31T00:00:00Z'));
  expect(
    (await f.pool.query('SELECT id,state FROM mio_library_recycle_batches ORDER BY id')).rows,
  ).toEqual(before.rows);
  expect(before.rows.some((row) => row.id === due.batchId)).toBe(true);
});
async function member(f: Fixture, b: Batch, h: HistoryRow) {
  await f.pool.query(
    `UPDATE mio_library_history SET deleted_at=(SELECT deleted_at FROM mio_library_recycle_batches WHERE id=$2) WHERE id=$1`,
    [h.historyId, b.batchId],
  );
  await f.pool.query(
    `INSERT INTO mio_library_recycle_batch_items(id,batch_id,owner_id,history_id,ordinal)
    SELECT $1,$2,$3,$4,coalesce(max(ordinal)+1,0) FROM mio_library_recycle_batch_items WHERE batch_id=$2`,
    [randomUUID(), b.batchId, owner, h.historyId],
  );
}

it.each([false, true].flatMap((both) => ['open', 'emptying'].map((state) => ({ both, state }))))(
  'rejects overlapping $state frozen batches (select both: $both)',
  async ({ both, state }) => {
    const f = await fixture();
    const stamp = (
      await f.pool.query<{ stamp: string }>(
        "SELECT (clock_timestamp()-interval '1 day')::text AS stamp",
      )
    ).rows[0]!.stamp;
    const first = await deletedHistory(f, { deletedAt: stamp });
    const second = await deletedHistory(f, { deletedAt: stamp });
    await member(f, second, first);
    await f.pool.query('UPDATE mio_library_recycle_batches SET state=$2 WHERE id=$1', [
      second.batchId,
      state,
    ]);
    const before = await persisted(f);
    await expect(
      f.history.restoreHistory(
        owner,
        randomUUID(),
        both ? [first.batchId, second.batchId] : [first.batchId],
      ),
    ).rejects.toMatchObject({ code: 'RECYCLE_CONFLICT' });
    expect(await persisted(f)).toEqual(before);
  },
);

async function persisted(f: Fixture) {
  const tables = (
    await f.pool.query<{ name: string }>(
      `SELECT tablename AS name FROM pg_tables WHERE schemaname=current_schema() ORDER BY tablename`,
    )
  ).rows;
  const result: Record<string, unknown> = {};
  for (const { name } of tables) {
    if (!/^[a-z_]+$/.test(name)) throw new Error('Unexpected fixture table');
    result[name] = (
      await f.pool.query(
        `SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb) AS rows FROM "${name}" t`,
      )
    ).rows[0]!.rows;
  }
  result.sequences = (
    await f.pool.query(
      `SELECT sequencename,last_value FROM pg_sequences WHERE schemaname=current_schema() ORDER BY sequencename`,
    )
  ).rows;
  return result;
}
async function blocked(f: Fixture, blocker: number, queryPart: string) {
  let pid = 0;
  await expect
    .poll(
      async () => {
        const rows = (
          await f.pool.query<{ pid: number }>(
            `SELECT pid FROM pg_stat_activity WHERE application_name=$1
      AND $2=ANY(pg_blocking_pids(pid)) AND position($3 in query)>0`,
            [f.database.applicationName, blocker, queryPart],
          )
        ).rows;
        if (rows.length === 1) pid = rows[0]!.pid;
        return rows.length;
      },
      { timeout: 2000, interval: 15 },
    )
    .toBe(1);
  return pid;
}
async function backendId(client: Pick<Pool, 'query'>) {
  return (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
}
function signedCursor(id: unknown, actor = owner, raw?: string) {
  const body = Buffer.from(raw ?? JSON.stringify(id)).toString('base64url');
  const signature = createHmac('sha256', secret)
    .update(JSON.stringify(['history-recycle-v1', actor, body]))
    .digest('base64url');
  return body + '.' + signature;
}

const origin = 'http://recycle-ui.test';
const listPath = '/api/v1/recycle-bin';
const restorePath = listPath + '/restores';
async function httpFixture(f: Fixture) {
  const identity = vi.fn(async (headers: Headers) =>
    headers.get('cookie') === 'session=owner'
      ? { userId: owner, sessionId: 'owner-session' }
      : null,
  );
  const server = createServer(createRecycleHandler(f.history, identity, [origin]));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture listener missing');
  const base = 'http://127.0.0.1:' + address.port;
  const request = (path = listPath, init: RequestInit = {}) =>
    fetch(base + path, {
      ...init,
      headers: {
        cookie: 'session=owner',
        origin,
        'content-type': 'application/json',
        ...init.headers,
      },
    });
  const restore = (batchIds: string[], requestId = randomUUID()) =>
    request(restorePath, { method: 'POST', body: JSON.stringify({ requestId, batchIds }) });
  return { identity, request, restore, base };
}
async function apiError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  const body = await response.json();
  expect(body).toEqual({
    error: { code, message: code, requestId: response.headers.get('x-request-id') },
  });
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
}

it('bounds owner lock wait before occupying history pool', async () => {
  const f = await fixture();
  const h = await deletedHistory(f);
  const blocker = await f.pool.connect();
  let result: Promise<unknown> | undefined;
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,72849713))', [owner]);
    const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
      .pid;
    const started = performance.now();
    result = f.history.restoreHistory(owner, randomUUID(), [h.batchId]).then(
      (value) => ({ kind: 'restored', value, elapsed: performance.now() - started }),
      (error) => ({
        kind: 'rejected',
        code: (error as { code?: string }).code,
        elapsed: performance.now() - started,
      }),
    );
    await expect
      .poll(
        async () =>
          (
            await f.pool.query(
              `SELECT pid FROM pg_stat_activity
      WHERE application_name=$1 AND $2=ANY(pg_blocking_pids(pid)) AND query LIKE '%pg_advisory_xact_lock%'`,
              [f.database.applicationName, pid],
            )
          ).rowCount,
        { timeout: 1500, interval: 20 },
      )
      .toBe(1);
    await delay(Math.max(0, 5500 - (performance.now() - started)));
    await blocker.query('ROLLBACK');
    const outcome = await result;
    const rows = (
      await f.pool.query(
        `SELECT b.state,h.deleted_at IS NOT NULL AS hidden,
      (SELECT count(*)::text FROM mio_library_restore_requests) AS receipts
      FROM mio_library_recycle_batches b JOIN mio_library_history h ON h.id=b.history_id WHERE b.id=$1`,
        [h.batchId],
      )
    ).rows;
    expect.soft(rows).toEqual([{ state: 'open', hidden: true, receipts: '0' }]);
    expect(outcome).toMatchObject({ kind: 'rejected', code: '55P03' });
    expect((outcome as { elapsed: number }).elapsed).toBeGreaterThanOrEqual(4500);
    expect((outcome as { elapsed: number }).elapsed).toBeLessThan(5500);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await result;
  }
}, 9000);

it('restores legacy headers and frozen root/member unions while preserving all independent metadata', async () => {
  const f = await fixture();
  await f.pool.query(personalLibrarySchemaSQL);
  await f.pool.query(materialSchemaSQL);
  const root = await deletedHistory(f, {
    sourceSnapshot: { sourceName: 'Frozen', prompt: 'private prompt' },
  });
  const child = await historyRow(f, { assetId: root.assetId, completedAt: null });
  await member(f, root, child);
  // A repeated root member must remain one member, and unrelated history is never revived.
  await member(f, root, root);
  const independent = await historyRow(f, { assetId: root.assetId });
  const untouched = await deletedHistory(f, { assetId: root.assetId });
  const legacy = await deletedHistory(f);
  const personalId = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_personal_items(id,owner_id,name,name_key,asset_id,source_kind,source_id)
    VALUES($1,$2,'saved.png','saved.png',$3,'generation_history',$4)`,
    [personalId, owner, root.assetId, root.historyId],
  );
  for (const [kind, resource, position] of [
    ['personal-library-item', personalId, 'source'],
    ['canvas-node', randomUUID(), 'result'],
    ['conversation-image', JSON.stringify(['conversation', 'request', 'digest']), 'input:0'],
  ])
    await f.pool.query(
      `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
    VALUES($1,$2,$3,$4,$5,$6)`,
      [randomUUID(), owner, root.assetId, kind, resource, position],
    );
  const groupId = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,upstream_scope,group_type,name,auth_status,state)
    VALUES($1,$2,'onelink',$3,'onelink-volc-ark','aigc','independent','not_applicable','ready')`,
    [groupId, owner, randomUUID()],
  );
  await f.pool.query(
    `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,source_asset_id,asset_type,name,state,registration_credential_version)
    VALUES($1,$2,'onelink',$3,$4,'image','independent','active',1)`,
    [randomUUID(), owner, groupId, root.assetId],
  );
  await f.pool.query(`UPDATE mio_library_history SET revision=9007199254740993 WHERE id=$1`, [
    child.historyId,
  ]);
  const before = await persisted(f);
  const requestId = randomUUID();
  const result = await f.history.restoreHistory(owner, requestId, [legacy.batchId, root.batchId]);
  expect(result.items).toEqual([
    {
      batchId: legacy.batchId,
      kind: 'history',
      historyIds: [legacy.historyId],
      restoredAt: expect.any(String),
    },
    {
      batchId: root.batchId,
      kind: 'history',
      historyIds: [root.historyId, child.historyId].sort(),
      restoredAt: expect.any(String),
    },
  ]);
  expect(result.items[0]!.restoredAt).toBe(result.items[1]!.restoredAt);
  const selected = [root.historyId, child.historyId, legacy.historyId];
  const changed = (
    await f.pool.query(
      `SELECT id,deleted_at,revision::text FROM mio_library_history WHERE id=ANY($1::uuid[]) ORDER BY id`,
      [selected],
    )
  ).rows;
  expect(
    changed.map((r) => ({ id: r.id, deleted_at: r.deleted_at, revision: r.revision })),
  ).toEqual(
    selected.sort().map((id) => ({
      id,
      deleted_at: null,
      revision: id === child.historyId ? '9007199254740994' : '1',
    })),
  );
  const after = await persisted(f);
  for (const key of Object.keys(before)) {
    if (
      ![
        'mio_library_history',
        'mio_library_recycle_batches',
        'mio_library_restore_requests',
      ].includes(key)
    )
      expect(after[key], key).toEqual(before[key]);
  }
  const immutable = (rows: unknown) =>
    (rows as Record<string, unknown>[]).map((row) =>
      Object.fromEntries(
        Object.entries(row).filter(([key]) => !['deleted_at', 'revision'].includes(key)),
      ),
    );
  expect(immutable(after.mio_library_history)).toEqual(immutable(before.mio_library_history));
  const batchImmutable = (rows: unknown) =>
    (rows as Record<string, unknown>[]).map((row) =>
      Object.fromEntries(
        Object.entries(row).filter(([key]) => !['state', 'restored_at'].includes(key)),
      ),
    );
  expect(batchImmutable(after.mio_library_recycle_batches)).toEqual(
    batchImmutable(before.mio_library_recycle_batches),
  );
  expect((await f.history.listRecycle(owner, { limit: 100 })).items.map((i) => i.batchId)).toEqual([
    untouched.batchId,
  ]);
  expect(
    (await f.history.list(owner, { mediaType: null, limit: 100 })).items.map((i) => i.historyId),
  ).toEqual(
    expect.arrayContaining([
      root.historyId,
      child.historyId,
      legacy.historyId,
      independent.historyId,
    ]),
  );
  expect((await f.history.resolve(owner, [legacy.assetId])).items[0]).toMatchObject({
    available: true,
  });
  const afterReads = await persisted(f);
  expect(afterReads).toEqual(after);
  expect(await f.history.restoreHistory(owner, requestId, [legacy.batchId, root.batchId])).toEqual(
    result,
  );
  expect(await persisted(f)).toEqual(after);
  await expect(
    f.history.restoreHistory(owner, requestId, [root.batchId, legacy.batchId]),
  ).rejects.toMatchObject({ status: 409, code: 'REQUEST_CONFLICT' });
  await expect(f.history.restoreHistory(owner, randomUUID(), [root.batchId])).rejects.toMatchObject(
    { status: 409, code: 'RECYCLE_CONFLICT' },
  );
});

it('replays its original frozen response after physical availability and expiry change', async () => {
  const f = await fixture();
  const b = await deletedHistory(f);
  const requestId = randomUUID();
  expect((await f.history.resolve(owner, [b.assetId])).items).toEqual([
    { assetId: b.assetId, available: false },
  ]);
  const response = await f.history.restoreHistory(owner, requestId, [b.batchId]);
  await f.pool.query(`UPDATE mio_assets SET state='expired',raw_key=NULL WHERE id=$1`, [b.assetId]);
  await f.pool.query(
    `WITH stamp AS (SELECT clock_timestamp()-interval '31 days' AS at) UPDATE mio_library_recycle_batches SET deleted_at=stamp.at,expires_at=stamp.at+interval '30 days' FROM stamp WHERE id=$1`,
    [b.batchId],
  );
  const before = await persisted(f);
  expect(await f.history.restoreHistory(owner, requestId, [b.batchId])).toEqual(response);
  expect(await persisted(f)).toEqual(before);
});

it.each([
  'missing-batch',
  'foreign-batch',
  'tombstone',
  'stamp',
  'active-history',
  'output-asset',
  'output-owner',
  'history-owner',
  'asset-owner',
  'pending',
  'expired',
  'null-key',
  'empty-key',
  'missing-member',
  'foreign-member',
  'hidden-member-owner',
] as const)('rolls back every selected batch on %s', async (fault) => {
  const f = await fixture();
  const first = await deletedHistory(f);
  const bad = await deletedHistory(f);
  let selected = bad.batchId;
  let code = 'RECYCLE_CONFLICT';
  let status = 409;
  if (fault === 'missing-batch') {
    selected = randomUUID();
    code = 'RECYCLE_NOT_FOUND';
    status = 404;
  }
  if (fault === 'foreign-batch') {
    selected = (await deletedHistory(f, { actor: 'other' })).batchId;
    code = 'RECYCLE_NOT_FOUND';
    status = 404;
  }
  if (fault === 'tombstone')
    await f.pool.query(
      `INSERT INTO mio_library_history_tombstones(output_id,deleted_at) VALUES($1,clock_timestamp())`,
      [bad.outputId],
    );
  if (fault === 'stamp')
    await f.pool.query(
      `UPDATE mio_library_history SET deleted_at=deleted_at+interval '1 microsecond' WHERE id=$1`,
      [bad.historyId],
    );
  if (fault === 'active-history')
    await f.pool.query('UPDATE mio_library_history SET deleted_at=NULL WHERE id=$1', [
      bad.historyId,
    ]);
  if (fault === 'output-asset')
    await f.pool.query('UPDATE mio_library_outputs SET asset_id=$2 WHERE id=$1', [
      bad.outputId,
      await asset(f),
    ]);
  if (fault === 'output-owner') {
    await f.pool.query(
      'ALTER TABLE mio_library_history DROP CONSTRAINT mio_library_history_output_id_owner_id_fkey',
    );
    await f.pool.query("UPDATE mio_library_outputs SET owner_id='other' WHERE id=$1", [
      bad.outputId,
    ]);
  }
  if (fault === 'history-owner') {
    await f.pool.query(
      'ALTER TABLE mio_library_history DROP CONSTRAINT mio_library_history_output_id_owner_id_fkey',
    );
    await f.pool.query(
      'ALTER TABLE mio_library_recycle_batches DROP CONSTRAINT mio_library_recycle_batches_history_id_owner_id_fkey',
    );
    await f.pool.query("UPDATE mio_library_history SET owner_id='other' WHERE id=$1", [
      bad.historyId,
    ]);
  }
  if (['asset-owner', 'pending', 'expired', 'null-key', 'empty-key'].includes(fault)) {
    code = 'RECYCLE_SOURCE_UNAVAILABLE';
    if (fault === 'asset-owner')
      await f.pool.query("UPDATE mio_assets SET owner_id='other' WHERE id=$1", [bad.assetId]);
    if (fault === 'pending' || fault === 'expired')
      await f.pool.query('UPDATE mio_assets SET state=$2 WHERE id=$1', [bad.assetId, fault]);
    if (fault === 'null-key' || fault === 'empty-key')
      await f.pool.query('UPDATE mio_assets SET raw_key=$2 WHERE id=$1', [
        bad.assetId,
        fault === 'null-key' ? null : '',
      ]);
  }
  if (fault === 'missing-member' || fault === 'foreign-member') {
    await f.pool.query(
      'ALTER TABLE mio_library_recycle_batch_items DROP CONSTRAINT mio_library_recycle_batch_items_history_id_owner_id_fkey',
    );
    const id =
      fault === 'missing-member'
        ? randomUUID()
        : (await historyRow(f, { actor: 'other' })).historyId;
    await f.pool.query(
      `INSERT INTO mio_library_recycle_batch_items(id,batch_id,owner_id,history_id,ordinal) VALUES($1,$2,$3,$4,0)`,
      [randomUUID(), bad.batchId, owner, id],
    );
  }
  if (fault === 'hidden-member-owner') {
    await f.pool.query(
      'ALTER TABLE mio_library_recycle_batch_items DROP CONSTRAINT mio_library_recycle_batch_items_batch_id_owner_id_fkey',
    );
    const foreign = await historyRow(f, { actor: 'other' });
    await f.pool.query(
      `INSERT INTO mio_library_recycle_batch_items(id,batch_id,owner_id,history_id,ordinal) VALUES($1,$2,'other',$3,0)`,
      [randomUUID(), bad.batchId, foreign.historyId],
    );
  }
  const before = await persisted(f);
  await expect(
    f.history.restoreHistory(owner, randomUUID(), [first.batchId, selected]),
  ).rejects.toMatchObject({ status, code });
  expect(await persisted(f)).toEqual(before);
});

it('rolls back a valid earlier batch when a later batch is expired at the exact original 30-day boundary', async () => {
  const f = await fixture();
  const first = await deletedHistory(f);
  const at = (
    await f.pool.query<{ at: string }>(`SELECT (clock_timestamp()-interval '30 days')::text AS at`)
  ).rows[0]!.at;
  const expired = await deletedHistory(f, { deletedAt: at });
  const before = await persisted(f);
  await expect(
    f.history.restoreHistory(owner, randomUUID(), [first.batchId, expired.batchId]),
  ).rejects.toMatchObject({ status: 409, code: 'RECYCLE_EXPIRED' });
  expect(await persisted(f)).toEqual(before);
  const page = await f.history.listRecycle(owner, { limit: 100 });
  expect(page.items.find((i) => i.batchId === expired.batchId)).toMatchObject({ remainingDays: 0 });
  expect(
    (
      await f.pool.query(
        `SELECT bool_and(expires_at=deleted_at+interval '30 days') AS exact FROM mio_library_recycle_batches`,
      )
    ).rows,
  ).toEqual([{ exact: true }]);
});

it.each(['mio_assets', 'mio_library_outputs'] as const)(
  'uses the database clock after a proven %s lock wait for expiry',
  async (table) => {
    const f = await fixture();
    const b = await deletedHistory(f);
    await f.pool.query(
      `WITH stamp AS (SELECT clock_timestamp()-interval '30 days'+interval '1300 milliseconds' AS at),
 h AS (UPDATE mio_library_history SET deleted_at=stamp.at FROM stamp WHERE id=$1)
 UPDATE mio_library_recycle_batches SET deleted_at=stamp.at,expires_at=stamp.at+interval '30 days' FROM stamp WHERE id=$2`,
      [b.historyId, b.batchId],
    );
    const before = await persisted(f);
    const blocker = await f.pool.connect();
    let run: Promise<unknown> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query(`SELECT id FROM ${table} WHERE id=$1 FOR UPDATE`, [
        table === 'mio_assets' ? b.assetId : b.outputId,
      ]);
      const pid = await backendId(blocker);
      run = f.history.restoreHistory(owner, randomUUID(), [b.batchId]).then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      await blocked(f, pid, 'FROM ' + table);
      await expect
        .poll(
          async () =>
            (
              await f.pool.query(
                `SELECT expires_at<=clock_timestamp() AS expired FROM mio_library_recycle_batches WHERE id=$1`,
                [b.batchId],
              )
            ).rows[0]!.expired,
          { timeout: 2500, interval: 25 },
        )
        .toBe(true);
      await blocker.query('ROLLBACK');
      expect(await run).toMatchObject({ error: { status: 409, code: 'RECYCLE_EXPIRED' } });
      expect(await persisted(f)).toEqual(before);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
      await run;
    }
  },
);

it('locks sorted assets then outputs then histories then batches, even when client order is reversed', async () => {
  const f = await fixture();
  const rows: Batch[] = [];
  for (const suffix of ['000000000001', '000000000002']) {
    const assetId = `10000000-0000-4000-8000-${suffix}`;
    await f.pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
    VALUES($1,$2,'lock.png','image/png',1,$3,$4,'ready',clock_timestamp())`,
      [assetId, owner, 'stage/' + assetId, 'raw/' + assetId],
    );
    rows.push(
      await deletedHistory(f, {
        assetId,
        outputId: `20000000-0000-4000-8000-${suffix}`,
        historyId: `30000000-0000-4000-8000-${suffix}`,
        batchId: `40000000-0000-4000-8000-${suffix}`,
      }),
    );
  }
  const locks: { client: PoolClient; pid: number; table: string }[] = [];
  let run: Promise<unknown> | undefined;
  try {
    for (const [table, key] of [
      ['mio_assets', 'assetId'],
      ['mio_library_outputs', 'outputId'],
      ['mio_library_history', 'historyId'],
      ['mio_library_recycle_batches', 'batchId'],
    ] as const) {
      for (const row of rows) {
        const client = await f.pool.connect();
        await client.query('BEGIN');
        await client.query(`SELECT id FROM ${table} WHERE id=$1 FOR UPDATE`, [row[key]]);
        locks.push({ client, pid: await backendId(client), table });
      }
    }
    run = f.history.restoreHistory(owner, randomUUID(), rows.map((r) => r.batchId).reverse());
    for (const lock of locks) {
      await blocked(f, lock.pid, 'FROM ' + lock.table);
      await lock.client.query('ROLLBACK');
    }
    expect(await run).toMatchObject({
      items: rows.toReversed().map((r) => ({ batchId: r.batchId, historyIds: [r.historyId] })),
    });
  } finally {
    for (const lock of locks) {
      await lock.client.query('ROLLBACK');
      lock.client.release();
    }
    await run;
  }
});

it.each(['membership', 'history-asset', 'root', 'batch-stamp', 'hidden-member-owner'] as const)(
  'rechecks %s committed while waiting for an asset lock',
  async (fault) => {
    const f = await fixture();
    const b = await deletedHistory(f);
    const newMember = await historyRow(f);
    const otherAsset = await asset(f);
    const foreignMember =
      fault === 'hidden-member-owner' ? await historyRow(f, { actor: 'other' }) : undefined;
    if (foreignMember)
      await f.pool.query(
        'ALTER TABLE mio_library_recycle_batch_items DROP CONSTRAINT mio_library_recycle_batch_items_batch_id_owner_id_fkey',
      );
    const blocker = await f.pool.connect();
    let run: Promise<unknown> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM mio_assets WHERE id=$1 FOR UPDATE', [b.assetId]);
      run = f.history.restoreHistory(owner, randomUUID(), [b.batchId]).then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      await blocked(f, await backendId(blocker), 'FROM mio_assets');
      if (fault === 'membership') await member(f, b, newMember);
      if (foreignMember)
        await f.pool.query(
          `INSERT INTO mio_library_recycle_batch_items(id,batch_id,owner_id,history_id,ordinal) VALUES($1,$2,'other',$3,0)`,
          [randomUUID(), b.batchId, foreignMember.historyId],
        );
      if (fault === 'history-asset')
        await f.pool.query('UPDATE mio_library_history SET asset_id=$2 WHERE id=$1', [
          b.historyId,
          otherAsset,
        ]);
      if (fault === 'root')
        await f.pool.query('UPDATE mio_library_recycle_batches SET history_id=$2 WHERE id=$1', [
          b.batchId,
          newMember.historyId,
        ]);
      if (fault === 'batch-stamp')
        await f.pool.query(
          `UPDATE mio_library_recycle_batches SET deleted_at=deleted_at+interval '1 microsecond',expires_at=expires_at+interval '1 microsecond' WHERE id=$1`,
          [b.batchId],
        );
      const before = await persisted(f);
      await blocker.query('ROLLBACK');
      expect(await run).toMatchObject({ error: { status: 409, code: 'RECYCLE_CONFLICT' } });
      expect(await persisted(f)).toEqual(before);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
      await run;
    }
  },
);

it('serializes concurrent same-owner replay and rejects a competing new request without a second revision', async () => {
  const f = await fixture();
  const b = await deletedHistory(f);
  const requestId = randomUUID();
  const [one, two] = await Promise.all([
    f.history.restoreHistory(owner, requestId, [b.batchId]),
    f.history.restoreHistory(owner, requestId, [b.batchId]),
  ]);
  expect(two).toEqual(one);
  await expect(f.history.restoreHistory(owner, randomUUID(), [b.batchId])).rejects.toMatchObject({
    code: 'RECYCLE_CONFLICT',
  });
  expect(
    (
      await f.pool.query(`SELECT revision::text FROM mio_library_history WHERE id=$1`, [
        b.historyId,
      ])
    ).rows,
  ).toEqual([{ revision: '1' }]);
  expect(
    (await f.pool.query('SELECT count(*)::text AS n FROM mio_library_restore_requests')).rows,
  ).toEqual([{ n: '1' }]);
});

it('rolls histories and batches back when the final receipt write fails', async () => {
  const f = await fixture();
  const b = await deletedHistory(f);
  await f.pool
    .query(`CREATE FUNCTION reject_restore_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'isolated receipt failure'; END $$;
 CREATE TRIGGER reject_restore_receipt BEFORE INSERT ON mio_library_restore_requests FOR EACH ROW EXECUTE FUNCTION reject_restore_receipt()`);
  const before = await persisted(f);
  await expect(f.history.restoreHistory(owner, randomUUID(), [b.batchId])).rejects.toMatchObject({
    code: 'P0001',
  });
  expect(await persisted(f)).toEqual(before);
});

it('paginates over 100 open batches exactly once using full microsecond timestamps and UUID ties', async () => {
  const f = await fixture();
  for (let i = 0; i < 107; i++)
    await deletedHistory(f, { deletedAt: `2026-11-20T10:00:00.00000${(i % 3) + 1}Z` });
  const foreign = await deletedHistory(f, { actor: 'other' });
  const restored = await deletedHistory(f);
  await f.history.restoreHistory(owner, randomUUID(), [restored.batchId]);
  const expected = (
    await f.pool.query<{ id: string }>(
      `SELECT id FROM mio_library_recycle_batches WHERE owner_id=$1 AND state='open' ORDER BY deleted_at DESC,id DESC`,
      [owner],
    )
  ).rows.map((r) => r.id);
  const before = await persisted(f);
  for (const limit of [1, 20, 100]) {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await f.history.listRecycle(owner, { limit, ...(cursor ? { cursor } : {}) });
      expect(page.items.length).toBeLessThanOrEqual(limit);
      expect(Number.isFinite(Date.parse(page.asOf))).toBe(true);
      seen.push(...page.items.map((i) => i.batchId));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(expected);
    expect(new Set(seen).size).toBe(107);
    expect(seen).not.toContain(foreign.batchId);
    expect(seen).not.toContain(restored.batchId);
  }
  expect(await persisted(f)).toEqual(before);
  expect(f.objects.downloadUrl).not.toHaveBeenCalled();
});

it('lists a root union once, fixed deadlines and only whitelisted display metadata with no media access', async () => {
  const f = await fixture();
  const b = await deletedHistory(f, {
    sourceSnapshot: {
      sourceName: 'source',
      projectName: 'project',
      canvasName: 'canvas',
      contextName: 'context',
      sourceDeleted: true,
      prompt: 'secret-prompt',
      rawKey: 'private-key',
      url: 'https://private',
      account: 'private-account',
      providerConfigId: randomUUID(),
    },
  });
  await member(f, b, b);
  const child = await historyRow(f);
  await member(f, b, child);
  const expired = await deletedHistory(f, {
    deletedAt: '2020-01-01T00:00:00Z',
    sourceSnapshot: {
      sourceName: 123,
      projectName: null,
      canvasName: [],
      contextName: {},
      sourceDeleted: 'true',
    },
  });
  const before = await persisted(f);
  const page = await f.history.listRecycle(owner, { limit: 100 });
  const row = page.items.find((i) => i.batchId === b.batchId)!;
  expect(Object.keys(row).sort()).toEqual(
    [
      'batchId',
      'kind',
      'historyId',
      'name',
      'mediaType',
      'sourceSnapshot',
      'deletedAt',
      'expiresAt',
      'remainingDays',
      'memberCount',
    ].sort(),
  );
  expect(row).toMatchObject({
    kind: 'history',
    historyId: b.historyId,
    name: 'original.png',
    mediaType: 'image',
    memberCount: 2,
    remainingDays: 29,
    sourceSnapshot: {
      sourceName: 'source',
      projectName: 'project',
      canvasName: 'canvas',
      contextName: 'context',
      sourceDeleted: true,
    },
  });
  expect(Date.parse(row.expiresAt) - Date.parse(row.deletedAt)).toBe(30 * 86400000);
  expect(page.items.find((i) => i.batchId === expired.batchId)).toMatchObject({
    remainingDays: 0,
    memberCount: 1,
    sourceSnapshot: {},
  });
  expect(JSON.stringify(page)).not.toMatch(
    /secret-prompt|private-key|private-account|rawKey|assetId|downloadUrl|providerConfigId/,
  );
  expect(f.objects.downloadUrl).not.toHaveBeenCalled();
  expect(await persisted(f)).toEqual(before);
});

it('fails closed when history and personal recycle batches expose the same identity', async () => {
  const f = await fixture();
  await f.pool.query(personalLibrarySchemaSQL);
  const h = await deletedHistory(f);
  const itemId = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_personal_items(id,owner_id,name,name_key,asset_id)
     VALUES($1,$2,'isolated.png','isolated.png',$3)`,
    [itemId, owner, h.assetId],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_batches(
       id,owner_id,kind,root_item_id,original_parent_id,state,deleted_at,expires_at
     ) SELECT $1,$2,'file',$3,NULL,'open',deleted_at,expires_at
       FROM mio_library_recycle_batches WHERE id=$1 AND owner_id=$2`,
    [h.batchId, owner, itemId],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_recycle_items(batch_id,owner_id,item_id,folder_id,asset_id,name,name_key)
     VALUES($1,$2,$3,NULL,$4,'isolated.png','isolated.png')`,
    [h.batchId, owner, itemId, h.assetId],
  );
  const before = await persisted(f);
  await expect(f.history.listRecycle(owner, { limit: 100 })).rejects.toMatchObject({
    status: 409,
    code: 'RECYCLE_CONFLICT',
  });
  const http = await httpFixture(f);
  await apiError(await http.request(listPath), 409, 'RECYCLE_CONFLICT');
  expect(await persisted(f)).toEqual(before);
});

it('binds canonical signed cursors to owner, persisted anchor and secret', async () => {
  const f = await fixture();
  const b = await deletedHistory(f);
  await deletedHistory(f);
  const first = await f.history.listRecycle(owner, { limit: 1 });
  const cursor = first.nextCursor!;
  const [body, signature] = cursor.split('.') as [string, string];
  const anchor = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as string;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const noncanonicalSignature =
    signature.slice(0, -1) + alphabet[alphabet.indexOf(signature.at(-1)!) + 1];
  const bad = [
    cursor + '.extra',
    body + '.' + signature + '=',
    body + '.' + noncanonicalSignature,
    body + '.' + signature.slice(1),
    cursor.replace(/^./, cursor[0] === 'A' ? 'B' : 'A'),
    signedCursor(randomUUID()),
    signedCursor([b.batchId]),
    signedCursor(b.batchId, owner, ' ' + JSON.stringify(b.batchId)),
    signedCursor(b.batchId, 'other'),
    'x'.repeat(513),
    '',
  ];
  const before = await persisted(f);
  for (const value of bad)
    await expect(
      f.history.listRecycle(owner, { limit: 1, cursor: value }),
      value,
    ).rejects.toMatchObject({ status: 400, code: 'CURSOR_INVALID' });
  await expect(f.history.listRecycle('other', { limit: 1, cursor })).rejects.toMatchObject({
    code: 'CURSOR_INVALID',
  });
  await f.pool.query(
    `UPDATE mio_library_recycle_batches SET state='restored',restored_at=clock_timestamp() WHERE id=$1`,
    [anchor],
  );
  expect((await f.history.listRecycle(owner, { limit: 1, cursor })).items).toHaveLength(1);
  // Canonical rejection is read-only, including receipts and sequence values.
  const after = await persisted(f);
  expect(after.mio_library_restore_requests).toEqual(before.mio_library_restore_requests);
  expect(after.sequences).toEqual(before.sequences);
});

it.each([0, 101, -1, 1.5, NaN, Infinity])(
  'rejects store listing limit %s without lifecycle writes',
  async (limit) => {
    const f = await fixture();
    const before = await persisted(f);
    await expect(f.history.listRecycle(owner, { limit })).rejects.toMatchObject({
      status: 400,
      code: 'QUERY_INVALID',
    });
    expect(await persisted(f)).toEqual(before);
  },
);

it('reads one readonly repeatable snapshot despite a committed observer change during its query', async () => {
  const f = await fixture();
  const b = await deletedHistory(f);
  await f.pool.query(`ALTER TABLE mio_library_history RENAME TO mio_library_history_rows;
 CREATE FUNCTION recycle_read_guard() RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$ BEGIN
 IF current_setting('transaction_read_only')<>'on' OR current_setting('transaction_isolation')<>'repeatable read'
 THEN RAISE EXCEPTION 'recycle listing must be readonly repeatable read'; END IF; RETURN true; END $$;
 CREATE VIEW mio_library_history AS SELECT * FROM mio_library_history_rows WHERE recycle_read_guard()`);
  const blocker = await f.pool.connect();
  let run: ReturnType<typeof f.history.listRecycle> | undefined;
  try {
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE mio_library_recycle_batch_items IN ACCESS EXCLUSIVE MODE');
    run = f.history.listRecycle(owner, { limit: 100 });
    await blocked(f, await backendId(blocker), 'cardinality');
    await f.pool.query(
      `UPDATE mio_library_history_rows SET display_name='committed new name' WHERE id=$1`,
      [b.historyId],
    );
    await f.pool.query(
      `UPDATE mio_library_recycle_batches SET state='restored',restored_at=clock_timestamp() WHERE id=$1`,
      [b.batchId],
    );
    await blocker.query('ROLLBACK');
    expect((await run).items).toEqual([
      expect.objectContaining({ batchId: b.batchId, name: 'original.png' }),
    ]);
    expect((await f.history.listRecycle(owner, { limit: 100 })).items).toEqual([]);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await run;
  }
});

it.each([
  { requestId: 'bad', batchIds: [randomUUID()] },
  { requestId: '00000000-0000-1000-8000-000000000001', batchIds: [randomUUID()] },
  { requestId: randomUUID(), batchIds: [] },
  { requestId: randomUUID(), batchIds: ['00000000-0000-1000-8000-000000000001'] },
  { requestId: randomUUID(), batchIds: ['bad'] },
  { requestId: randomUUID(), batchIds: null },
  { requestId: randomUUID(), batchIds: [null] },
])('rejects invalid restoration UUID/envelope %j', async (value) => {
  const f = await fixture();
  const before = await persisted(f);
  await expect(
    f.history.restoreHistory(owner, value.requestId, value.batchIds as string[]),
  ).rejects.toMatchObject({ status: 400, code: 'BODY_INVALID' });
  expect(await persisted(f)).toEqual(before);
});

it('rejects duplicate batch identities without creating a request receipt', async () => {
  const f = await fixture();
  const b = await deletedHistory(f);
  const before = await persisted(f);
  await expect(
    f.history.restoreHistory(owner, randomUUID(), [b.batchId, b.batchId]),
  ).rejects.toMatchObject({ status: 400, code: 'BODY_INVALID' });
  expect(await persisted(f)).toEqual(before);
});

it('serves genuine PG list/restore/replay HTTP with Cookie-only identity and no-store privacy', async () => {
  const f = await fixture();
  const b = await deletedHistory(f, {
    sourceSnapshot: { sourceName: 'display', prompt: 'private-prompt' },
  });
  const h = await httpFixture(f);
  const response = await h.request(listPath, {
    headers: { authorization: 'Bearer ignored', 'x-user-id': 'other' },
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    items: [{ batchId: b.batchId, kind: 'history', sourceSnapshot: { sourceName: 'display' } }],
    nextCursor: null,
    asOf: expect.any(String),
  });
  expect(response.headers.get('access-control-allow-origin')).toBe(origin);
  expect(response.headers.get('access-control-allow-credentials')).toBe('true');
  expect(response.headers.get('vary')).toBe('Origin');
  expect(response.headers.get('cache-control')).toBe('no-store');
  const requestId = randomUUID();
  const restored = await h.restore([b.batchId], requestId);
  expect(restored.status).toBe(200);
  const result = await restored.json();
  expect(result).toMatchObject({
    items: [
      {
        batchId: b.batchId,
        kind: 'history',
        historyIds: [b.historyId],
        restoredAt: expect.any(String),
      },
    ],
  });
  expect(await (await h.restore([b.batchId], requestId)).json()).toEqual(result);
  await apiError(await h.restore([b.batchId]), 409, 'RECYCLE_CONFLICT');
  expect((await (await h.request()).json()).items).toEqual([]);
  for (const [headers] of h.identity.mock.calls)
    expect([...headers.entries()]).toEqual([['cookie', 'session=owner']]);
  expect(f.objects.downloadUrl).not.toHaveBeenCalled();
});

it.each([
  '?unknown=x',
  '?limit=0',
  '?limit=101',
  '?limit=01',
  '?limit=1.0',
  '?limit=',
  '?limit=1&limit=2',
  '?cursor=',
  '?cursor=x&cursor=x',
])('rejects listing query %s', async (query) => {
  const f = await fixture();
  const h = await httpFixture(f);
  const before = await persisted(f);
  await apiError(await h.request(listPath + query), 400, 'QUERY_INVALID');
  expect(await persisted(f)).toEqual(before);
});

it.each([
  [listPath + '/', 'GET', 404, 'NOT_FOUND'],
  [restorePath + '/', 'POST', 404, 'NOT_FOUND'],
  [listPath + '/purge', 'POST', 404, 'NOT_FOUND'],
  [listPath + '/empty', 'POST', 404, 'NOT_FOUND'],
  [listPath, 'DELETE', 405, 'METHOD_NOT_ALLOWED'],
  [listPath, 'POST', 405, 'METHOD_NOT_ALLOWED'],
  [restorePath, 'GET', 405, 'METHOD_NOT_ALLOWED'],
  [restorePath, 'DELETE', 405, 'METHOD_NOT_ALLOWED'],
  [restorePath + '?owner=other', 'POST', 400, 'QUERY_INVALID'],
] as const)('keeps exact route/method boundary %s %s', async (path, method, status, code) => {
  const f = await fixture();
  const h = await httpFixture(f);
  const before = await persisted(f);
  const response = await h.request(path, { method, ...(method === 'POST' ? { body: '{}' } : {}) });
  await apiError(response, status, code);
  if (status === 405)
    expect(response.headers.get('allow')).toBe(
      path === listPath ? 'GET, OPTIONS' : 'POST, OPTIONS',
    );
  expect(await persisted(f)).toEqual(before);
});

it.each([
  '',
  'null',
  'http://recycle-ui.test/',
  'http://recycle-ui.test.evil',
  'https://recycle-ui.test',
])('rejects unapproved Origin %j before identity', async (value) => {
  const f = await fixture();
  const h = await httpFixture(f);
  await apiError(
    await h.request(restorePath, { method: 'POST', headers: { origin: value }, body: '{}' }),
    403,
    'ORIGIN_DENIED',
  );
  expect(h.identity).not.toHaveBeenCalled();
});

it('requires mutation Origin and JSON while allowing originless authenticated listing', async () => {
  const f = await fixture();
  const h = await httpFixture(f);
  const raw = await fetch(h.base + restorePath, {
    method: 'POST',
    headers: { cookie: 'session=owner', 'content-type': 'application/json' },
    body: '{}',
  });
  await apiError(raw, 403, 'ORIGIN_REQUIRED');
  await apiError(
    await h.request(restorePath, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{}',
    }),
    415,
    'JSON_REQUIRED',
  );
  expect(h.identity).not.toHaveBeenCalled();
  expect((await fetch(h.base + listPath, { headers: { cookie: 'session=owner' } })).status).toBe(
    200,
  );
});

it.each([listPath, restorePath])(
  'answers exact CORS preflight without accessing identity for %s',
  async (path) => {
    const f = await fixture();
    const h = await httpFixture(f);
    const response = await h.request(path, { method: 'OPTIONS', headers: { cookie: '' } });
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
    expect(response.headers.get('access-control-allow-methods')).toBe(
      path === listPath ? 'GET, OPTIONS' : 'POST, OPTIONS',
    );
    expect(response.headers.get('access-control-allow-headers')).toBe('Content-Type');
    await apiError(await fetch(h.base + path, { method: 'OPTIONS' }), 403, 'ORIGIN_REQUIRED');
    expect(h.identity).not.toHaveBeenCalled();
  },
);

it('authenticates before reading malformed or oversized mutation bodies and ignores bearer impersonation', async () => {
  const f = await fixture();
  const h = await httpFixture(f);
  const before = await persisted(f);
  await apiError(
    await h.request(restorePath, {
      method: 'POST',
      headers: { cookie: '', authorization: 'Bearer owner', 'x-user-id': owner },
      body: 'x'.repeat(33000),
    }),
    401,
    'UNAUTHORIZED',
  );
  await apiError(
    await h.request(listPath, { headers: { cookie: '', authorization: 'Bearer owner' } }),
    401,
    'UNAUTHORIZED',
  );
  expect(await persisted(f)).toEqual(before);
});

it.each(['revoked', 'user', 'session'] as const)(
  'rechecks %s identity after a streamed body and never restores',
  async (change) => {
    const f = await fixture();
    const b = await deletedHistory(f);
    const h = await httpFixture(f);
    const before = await persisted(f);
    const response = new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const request = httpRequest(
        h.base + restorePath,
        {
          method: 'POST',
          headers: { origin, cookie: 'session=owner', 'content-type': 'application/json' },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () =>
            resolve({
              status: res.statusCode!,
              body: JSON.parse(Buffer.concat(chunks).toString()),
            }),
          );
          res.on('error', reject);
        },
      );
      request.on('error', reject);
      request.write('{');
      void expect
        .poll(() => h.identity.mock.calls.length, { timeout: 1000, interval: 10 })
        .toBe(1)
        .then(() => {
          h.identity.mockResolvedValue(
            change === 'revoked'
              ? null
              : {
                  userId: change === 'user' ? 'other' : owner,
                  sessionId: change === 'session' ? 'other' : 'owner-session',
                },
          );
          request.end(JSON.stringify({ requestId: randomUUID(), batchIds: [b.batchId] }).slice(1));
        })
        .catch((error) => {
          request.destroy();
          reject(error);
        });
    });
    expect(await response).toMatchObject({
      status: 401,
      body: { error: { code: 'UNAUTHORIZED' } },
    });
    expect(h.identity).toHaveBeenCalledTimes(2);
    expect(await persisted(f)).toEqual(before);
  },
);

it.each([
  '',
  '{',
  'null',
  'true',
  '42',
  '"text"',
  '[]',
  '{"requestId":"bad","batchIds":[]}',
  '{"requestId":null,"batchIds":null}',
  '{"requestId":"00000000-0000-4000-8000-000000000001","batchIds":[],"owner":"other"}',
])('rejects malformed restore body %j', async (body) => {
  const f = await fixture();
  const h = await httpFixture(f);
  const before = await persisted(f);
  await apiError(await h.request(restorePath, { method: 'POST', body }), 400, 'BODY_INVALID');
  expect(await persisted(f)).toEqual(before);
});

it('rejects invalid UTF-8 and enforces 32768 bytes rather than character count', async () => {
  const f = await fixture();
  const b = await deletedHistory(f);
  const h = await httpFixture(f);
  const before = await persisted(f);
  const bytes = Buffer.concat([
    Buffer.from('{"requestId":"'),
    Buffer.from([0xff]),
    Buffer.from('","batchIds":[]}'),
  ]);
  await apiError(
    await h.request(restorePath, { method: 'POST', body: bytes }),
    400,
    'BODY_INVALID',
  );
  const body = JSON.stringify({ requestId: randomUUID(), batchIds: [b.batchId] });
  expect(Buffer.byteLength(body)).toBeLessThan(32768);
  const exact = body + ' '.repeat(32768 - Buffer.byteLength(body));
  await apiError(
    await h.request(restorePath, { method: 'POST', body: exact + ' ' }),
    413,
    'BODY_TOO_LARGE',
  );
  await apiError(
    await h.request(restorePath, { method: 'POST', body: ' '.repeat(10) + '界'.repeat(11000) }),
    413,
    'BODY_TOO_LARGE',
  );
  expect(await persisted(f)).toEqual(before);
  expect((await h.request(restorePath, { method: 'POST', body: exact })).status).toBe(200);
});

it('accepts more than 100 distinct restore IDs within the body bound without an artificial count cap', async () => {
  const f = await fixture();
  const ids: string[] = [];
  for (let i = 0; i < 101; i++) ids.push((await deletedHistory(f)).batchId);
  const h = await httpFixture(f);
  const response = await h.restore(ids);
  expect(response.status).toBe(200);
  expect((await response.json()).items.map((i: { batchId: string }) => i.batchId)).toEqual(ids);
});

it('ends an unfinished authenticated body after ten seconds without lifecycle writes', async () => {
  const f = await fixture();
  const h = await httpFixture(f);
  const before = await persisted(f);
  const started = performance.now();
  const request = httpRequest(h.base + restorePath, {
    method: 'POST',
    headers: { origin, cookie: 'session=owner', 'content-type': 'application/json' },
  });
  const response = new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    request.on('error', reject);
    request.on('response', (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () =>
        resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) }),
      );
    });
  });
  try {
    request.write('{');
    expect(await response).toMatchObject({
      status: 408,
      body: { error: { code: 'BODY_TIMEOUT' } },
    });
    expect(performance.now() - started).toBeGreaterThanOrEqual(9800);
    expect(performance.now() - started).toBeLessThan(12000);
    expect(h.identity).toHaveBeenCalledTimes(1);
    expect(await persisted(f)).toEqual(before);
  } finally {
    request.destroy();
  }
}, 14000);

it('sanitizes missing-schema database failures and never exposes SQL, keys or connection details', async () => {
  const f = await fixture();
  const b = await deletedHistory(f);
  const h = await httpFixture(f);
  await f.pool.query(
    'ALTER TABLE mio_library_recycle_batches RENAME TO unavailable_recycle_batches',
  );
  await apiError(await h.request(), 503, 'RECYCLE_UNAVAILABLE');
  await apiError(await h.restore([b.batchId]), 503, 'RECYCLE_UNAVAILABLE');
  expect(
    (
      await f.pool.query(
        `SELECT deleted_at IS NOT NULL AS hidden FROM mio_library_history WHERE id=$1`,
        [b.historyId],
      )
    ).rows,
  ).toEqual([{ hidden: true }]);
  expect(
    (await f.pool.query('SELECT count(*)::text AS n FROM mio_library_restore_requests')).rows,
  ).toEqual([{ n: '0' }]);
});

it('isolates the same request key by owner and hides foreign batch identity over HTTP', async () => {
  const f = await fixture();
  const own = await deletedHistory(f);
  const other = await deletedHistory(f, { actor: 'other' });
  const h = await httpFixture(f);
  const requestId = randomUUID();
  const before = await persisted(f);
  await apiError(await h.restore([other.batchId]), 404, 'RECYCLE_NOT_FOUND');
  await apiError(await h.restore([randomUUID()]), 404, 'RECYCLE_NOT_FOUND');
  expect(await persisted(f)).toEqual(before);
  const a = await f.history.restoreHistory(owner, requestId, [own.batchId]);
  const b = await f.history.restoreHistory('other', requestId, [other.batchId]);
  expect(a.items.map((i) => i.batchId)).toEqual([own.batchId]);
  expect(b.items.map((i) => i.batchId)).toEqual([other.batchId]);
  expect(
    (
      await f.pool.query(
        'SELECT owner_id FROM mio_library_restore_requests WHERE request_id=$1 ORDER BY owner_id',
        [requestId],
      )
    ).rows,
  ).toEqual([{ owner_id: 'other' }, { owner_id: owner }]);
});

it('uses the listing default of 20 and accepts explicit HTTP page limits 1 and 100', async () => {
  const f = await fixture();
  for (let i = 0; i < 21; i++) await deletedHistory(f);
  const h = await httpFixture(f);
  const first = await (await h.request()).json();
  expect(first.items).toHaveLength(20);
  expect(typeof first.nextCursor).toBe('string');
  expect((await (await h.request(listPath + '?limit=1')).json()).items).toHaveLength(1);
  const all = await (await h.request(listPath + '?limit=100')).json();
  expect(all.items).toHaveLength(21);
  expect(all.nextCursor).toBeNull();
});

it('rolls back a terminated isolated restore session and permits a clean subsequent request', async () => {
  const f = await fixture();
  const b = await deletedHistory(f);
  const before = await persisted(f);
  const blocker = await f.pool.connect();
  let run: Promise<unknown> | undefined;
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM mio_assets WHERE id=$1 FOR UPDATE', [b.assetId]);
    run = f.history.restoreHistory(owner, randomUUID(), [b.batchId]).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    const victim = await blocked(f, await backendId(blocker), 'FROM mio_assets');
    const terminated = await f.pool.query(
      `SELECT pg_terminate_backend(pid) AS stopped FROM pg_stat_activity WHERE pid=$1 AND application_name=$2`,
      [victim, f.database.applicationName],
    );
    expect(terminated.rows).toEqual([{ stopped: true }]);
    expect(await run).toHaveProperty('error');
    await blocker.query('ROLLBACK');
    expect(await persisted(f)).toEqual(before);
    await expect
      .poll(
        async () =>
          (
            await f.pool.query(
              'SELECT pid FROM pg_stat_activity WHERE pid=$1 AND application_name=$2',
              [victim, f.database.applicationName],
            )
          ).rowCount,
        { timeout: 1000, interval: 20 },
      )
      .toBe(0);
    expect(
      (await f.history.restoreHistory(owner, randomUUID(), [b.batchId])).items[0]!.historyIds,
    ).toEqual([b.historyId]);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await run;
  }
});
