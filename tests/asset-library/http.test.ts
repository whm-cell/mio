import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { AssetLibraryError } from '../../src/asset-library/contracts.ts';
import { libraryFixture } from './fixture.ts';
import { replaceBusinessAssetReference } from '../../src/asset-library/references.ts';

it('serializes only explicit public diagnostics for owner requests', async () => {
  const f = await libraryFixture();
  const history = vi.spyOn(f.service, 'history');
  for (const publicMessage of ['导入文件超过 16 MiB', undefined]) {
    history.mockRejectedValueOnce(
      new AssetLibraryError(
        413,
        'IMPORT_TOO_LARGE',
        'internal diagnostic',
        publicMessage ? { publicMessage } : undefined,
      ),
    );
    const response = await f.call('/api/v1/asset-history');
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      error: {
        code: 'IMPORT_TOO_LARGE',
        message: publicMessage ?? 'IMPORT_TOO_LARGE',
        requestId: expect.any(String),
      },
    });
  }
});

it('parses HTTP input exactly once: unknown filters, malformed/bound cursors, duplicate IDs and extra fields fail', async () => {
  const f = await libraryFixture();
  const first = await f.history();
  for (const query of [
    'name=cat',
    'displayPrompt=x',
    'projectId=x',
    'date=2026-11-28',
    'module=x',
    'mediaType=unknown',
    'limit=0',
    'limit=101',
    'limit=01',
    'limit=1&limit=2',
    'cursor=',
    'cursor=not-json',
    'mediaType=image&mediaType=image',
  ]) {
    const response = await f.call('/api/v1/asset-history?' + query);
    expect(response.status, query).toBe(400);
    expect((await response.json()).error.code).toBe('QUERY_INVALID');
  }
  const deletion = await f.call('/api/v1/asset-history/deletions', {
    requestId: randomUUID(),
    historyIds: [first.historyId, first.historyId],
  });
  expect(deletion.status).toBe(400);
  expect((await deletion.json()).error.code).toBe('BODY_INVALID');
  for (const body of [
    { assetIds: [first.input.assetId, first.input.assetId] },
    { assetIds: [], materialIds: [first.input.assetId, first.input.assetId] },
    { assetIds: [first.input.assetId], supplier_asset_id: 'secret' },
    { assetIds: [first.input.assetId], canvasId: randomUUID(), dramaProjectId: randomUUID() },
    { assetIds: [first.input.assetId], canvasId: null },
    { assetIds: [] },
    { materialIds: [randomUUID()] },
    { assetIds: Array.from({ length: 201 }, () => randomUUID()) },
  ]) {
    const response = await f.call('/api/v1/assets/resolve', body);
    expect(response.status, JSON.stringify(body)).toBe(400);
    expect((await response.json()).error.code).toBe('BODY_INVALID');
  }
  expect(
    (await f.call('/api/v1/assets/resolve?module=history', { assetIds: [first.input.assetId] }))
      .status,
  ).toBe(400);
  const max = await f.call('/api/v1/assets/resolve', {
    assetIds: Array.from({ length: 200 }, () => randomUUID()),
  });
  expect(max.status).toBe(200);
  expect((await max.json()).assets).toHaveLength(200);
  expect(
    (await f.pool.query('SELECT state FROM mio_asset_history WHERE id=$1', [first.historyId]))
      .rows[0].state,
  ).toBe('active');
});

it('keeps authentication, Origin, methods, no-store and JSON requirements at the HTTP boundary', async () => {
  const f = await libraryFixture();
  const path = '/api/v1/asset-history';
  expect((await f.call(path, undefined, '')).status).toBe(401);
  expect((await f.call(path, undefined, 'owner', 'DELETE')).status).toBe(405);
  expect((await f.call(path + '/unknown')).status).toBe(404);
  const base = new URL((await f.call(path)).url).origin;
  const badOrigin = await fetch(base + path, {
    headers: { origin: 'https://evil.invalid', cookie: 'owner' },
  });
  expect(badOrigin.status).toBe(403);
  const missingOrigin = await fetch(base + '/api/v1/assets/resolve', {
    method: 'POST',
    headers: { cookie: 'owner', 'content-type': 'application/json' },
    body: '{}',
  });
  expect(missingOrigin.status).toBe(403);
  const wrongType = await fetch(base + '/api/v1/assets/resolve', {
    method: 'POST',
    headers: { origin: 'https://app.invalid', cookie: 'owner', 'content-type': 'text/plain' },
    body: '{}',
  });
  expect(wrongType.status).toBe(415);
  const preflight = await fetch(base + '/api/v1/assets/resolve', {
    method: 'OPTIONS',
    headers: { origin: 'https://app.invalid' },
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
  const response = await f.call(path);
  expect(response.headers.get('cache-control')).toContain('no-store');
});

it('is atomic and idempotent under concurrent history deletes, with owner isolation and fixed 30-day batches', async () => {
  const f = await libraryFixture();
  const first = await f.history();
  const other = await f.history({ ownerId: f.otherId });
  const badBatch = await f.call('/api/v1/asset-history/deletions', {
    requestId: randomUUID(),
    historyIds: [first.historyId, other.historyId],
  });
  expect(badBatch.status).toBe(404);
  expect((await f.pool.query('SELECT * FROM mio_recycle_batches')).rows).toEqual([]);
  const request = { requestId: randomUUID(), historyIds: [first.historyId] };
  const concurrent = await Promise.all(
    Array.from({ length: 4 }, () => f.call('/api/v1/asset-history/deletions', request)),
  );
  expect(concurrent.map((response) => response.status)).toEqual([200, 200, 200, 200]);
  const responses = await Promise.all(concurrent.map((response) => response.json()));
  expect(
    responses.every((response) => JSON.stringify(response) === JSON.stringify(responses[0])),
  ).toBe(true);
  const different = await f.call('/api/v1/asset-history/deletions', {
    ...request,
    requestId: randomUUID(),
  });
  expect(different.status).toBe(409);
  expect((await f.pool.query('SELECT * FROM mio_recycle_batches')).rows).toHaveLength(1);
  expect(
    (
      await f.pool.query(
        `SELECT expires_at=deleted_at+interval '30 days' AS fixed FROM mio_recycle_batches`,
      )
    ).rows[0].fixed,
  ).toBe(true);
  expect((await f.pool.query('SELECT * FROM mio_recycle_members')).rows).toHaveLength(1);
  expect(
    (await f.call('/api/v1/asset-history', undefined, 'other').then((r) => r.json())).items[0]
      .historyId,
  ).toBe(other.historyId);
});

it('L14: mixed resolve results conceal missing/other-owner IDs and do not create any reference', async () => {
  const f = await libraryFixture();
  const first = await f.history();
  const other = await f.history({ ownerId: f.otherId });
  const missing = randomUUID();
  const holdsBefore = (
    await f.pool.query(
      'SELECT * FROM mio_asset_holders ORDER BY owner_id,asset_id,holder_type,holder_id',
    )
  ).rows;
  const resolved = await f
    .call('/api/v1/assets/resolve', {
      assetIds: [first.input.assetId, other.input.assetId, missing],
    })
    .then((r) => r.json());
  expect(resolved.assets[0]).toMatchObject({
    assetId: first.input.assetId,
    available: true,
    filename: 'source.png',
    size: 42,
    width: 100,
    height: 200,
  });
  expect(resolved.assets.slice(1)).toEqual([
    { assetId: other.input.assetId, available: false },
    { assetId: missing, available: false },
  ]);
  expect(
    (
      await f.pool.query(
        'SELECT * FROM mio_asset_holders ORDER BY owner_id,asset_id,holder_type,holder_id',
      )
    ).rows,
  ).toEqual(holdsBefore);
  await f.pool.query(
    `INSERT INTO mio_asset_gc_objects(object_key,owner_id,state)
    SELECT raw_key,owner_id,'deleting' FROM mio_assets WHERE id=$1`,
    [first.input.assetId],
  );
  expect(
    (
      await f
        .call('/api/v1/assets/resolve', { assetIds: [first.input.assetId] })
        .then((r) => r.json())
    ).assets[0].available,
  ).toBe(false);
  await expect(
    f.transaction((client) =>
      replaceBusinessAssetReference(client, f.ownerId, {
        context: { type: 'canvas', id: randomUUID() },
        positionId: 'node',
        assetIds: [first.input.assetId],
      }),
    ),
  ).rejects.toMatchObject({ status: 404, code: 'ASSET_NOT_FOUND' });
});

it('resolves valid local and remote-only materials without exposing supplier IDs or relying on source history', async () => {
  const f = await libraryFixture();
  const first = await f.history();
  const group = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,
    upstream_scope,group_type,name,auth_status,state)
    VALUES($1,$2,'onelink',$3,'onelink-volc-ark','aigc','组','not_applicable','ready')`,
    [group, f.ownerId, randomUUID()],
  );
  const local = randomUUID(),
    remote = randomUUID(),
    invalid = randomUUID();
  for (const [id, source, state] of [
    [local, first.input.assetId, 'active'],
    [remote, null, 'active'],
    [invalid, null, 'rejected'],
  ]) {
    await f.pool.query(
      `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,source_asset_id,
      upstream_asset_id,asset_type,name,state,registration_credential_version)
      VALUES($1,$2,'onelink',$3,$4,$5,'image','图片',$6,1)`,
      [id, f.ownerId, group, source, `supplier-${id}`, state],
    );
  }
  await f.service.deleteHistory(f.actor, {
    requestId: randomUUID(),
    historyIds: [first.historyId],
  });
  await f.pool.query("UPDATE mio_asset_history SET state='purged',asset_id=NULL WHERE id=$1", [
    first.historyId,
  ]);
  const result = await f
    .call('/api/v1/assets/resolve', {
      assetIds: [first.input.assetId],
      materialIds: [local, remote, invalid, randomUUID()],
    })
    .then((r) => r.json());
  expect(result.assets[0].available).toBe(true);
  expect(result.materials[0]).toMatchObject({
    materialId: local,
    available: true,
    assetId: first.input.assetId,
    filename: 'source.png',
    size: 42,
    previewUnavailable: false,
  });
  expect(result.materials[1]).toEqual({
    materialId: remote,
    available: true,
    previewUnavailable: true,
  });
  expect(result.materials[2]).toEqual({ materialId: invalid, available: false });
  expect(result.materials[3].available).toBe(false);
  expect(JSON.stringify(result)).not.toContain('supplier');
  const other = await f
    .call('/api/v1/assets/resolve', { assetIds: [], materialIds: [local, remote] }, 'other')
    .then((r) => r.json());
  expect(other.materials).toEqual([
    { materialId: local, available: false },
    { materialId: remote, available: false },
  ]);
  await f.pool.query("UPDATE mio_materials SET state='deleted' WHERE id=$1", [local]);
  const removed = await f
    .call('/api/v1/assets/resolve', { assetIds: [first.input.assetId], materialIds: [local] })
    .then((r) => r.json());
  expect(removed.assets[0].available).toBe(false);
  expect(removed.materials[0].available).toBe(false);
});
