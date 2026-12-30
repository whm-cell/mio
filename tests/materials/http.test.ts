import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished, vi } from 'vitest';
import { materialFixture, envelope } from './fixture.ts';
import { createMaterialHandler } from '../../src/materials/http.ts';

it('enforces Cookie/Origin/JSON/strict fields, owner filtering, pagination and fixed public views at HTTP', async () => {
  const f = await materialFixture();
  onTestFinished(() => f.close());
  const origin = 'https://client.example';
  const identity = vi.fn(async (headers: Headers) =>
    headers.get('cookie') === 'session=owner'
      ? f.actor
      : headers.get('cookie') === 'session=other'
        ? { userId: 'other', sessionId: 'other' }
        : null,
  );
  const handler = createMaterialHandler(f.service, identity, [origin]);
  const server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error();
  const base = `http://127.0.0.1:${address.port}/api/v1/materials`;
  const call = (
    path: string,
    method = 'GET',
    value?: unknown,
    extra: Record<string, string> = {},
  ) =>
    fetch(`${base}${path}`, {
      method,
      headers: {
        origin,
        cookie: 'session=owner',
        ...(value !== undefined ? { 'content-type': 'application/json' } : {}),
        ...extra,
      },
      ...(value !== undefined ? { body: JSON.stringify(value) } : {}),
    });
  const groupPath = `/groups/${randomUUID()}`;
  const methods = [
    ['/groups', 'GET, POST, OPTIONS'],
    [groupPath, 'GET, PATCH, OPTIONS'],
    [`${groupPath}/materials`, 'GET, POST, OPTIONS'],
    [`${groupPath}/sync`, 'POST, OPTIONS'],
  ] as const;
  for (const [path, allowed] of methods) {
    const preflight = await call(path, 'OPTIONS', undefined, { cookie: '' });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-methods')).toBe(allowed);
    expect(preflight.headers.get('access-control-allow-headers')).toBe('Content-Type');
    expect(preflight.headers.get('access-control-allow-credentials')).toBe('true');
    const deniedMethod = await call(path, 'PUT', undefined, { cookie: '' });
    expect(deniedMethod.status).toBe(405);
    expect(deniedMethod.headers.get('allow')).toBe(allowed);
  }
  expect((await fetch(`${base}/groups`, { method: 'OPTIONS' })).status).toBe(403);
  expect((await call('/groups/malformed/materials', 'OPTIONS')).status).toBe(404);
  expect((await call('/auth-sessions', 'OPTIONS')).status).toBe(404);
  expect((await call(`/auth-sessions/${randomUUID()}/refresh`, 'OPTIONS')).status).toBe(404);
  expect(identity).not.toHaveBeenCalled();
  identity.mockResolvedValueOnce(null);
  const revoked = await call('/groups', 'POST', {
    requestId: randomUUID(),
    type: 'aigc',
    name: 'Revoked',
  });
  expect(revoked.status).toBe(401);
  expect(identity).toHaveBeenCalledOnce();
  expect(f.transport).not.toHaveBeenCalled();
  expect(
    (await call('/groups', 'GET', undefined, { cookie: '', authorization: 'Bearer service-token' }))
      .status,
  ).toBe(401);
  expect((await call('/groups', 'POST', {}, { origin: 'https://evil.example' })).status).toBe(403);
  expect(
    (await call('/groups', 'POST', { requestId: randomUUID(), type: 'real', name: 'Forged' }))
      .status,
  ).toBe(400);
  expect(
    (
      await call('/groups', 'POST', {
        requestId: randomUUID(),
        type: 'aigc',
        name: 'Forged',
        owner: 'other',
      })
    ).status,
  ).toBe(400);
  expect((await call('/groups?limit=0')).status).toBe(400);
  expect((await call('/groups?limit=2&limit=3')).status).toBe(400);
  const invalid = Buffer.from(
    JSON.stringify({ createdAt: '2026-11-20T00:00:00.000000Z', id: '-'.repeat(36) }),
  ).toString('base64url');
  expect((await call(`/groups?cursor=${invalid}`)).status).toBe(400);
  identity.mockClear();
  const created = await call('/groups', 'POST', {
    requestId: randomUUID(),
    type: 'aigc',
    name: 'HTTP Group',
  });
  expect(created.status).toBe(201);
  expect(identity).toHaveBeenCalledOnce();
  const result = (await created.json()) as {
    group: { groupId: string; revision: number };
    operation: { operationId: string };
  };
  expect(result).toMatchObject({ group: { state: 'ready' }, operation: { state: 'succeeded' } });
  expect(JSON.stringify(result)).not.toMatch(
    /upstream|apiKey|ciphertext|nonce|synthetic-material-private-key/,
  );
  const id = result.group.groupId;
  const older = await f.create('Older Group');
  await f.pool.query(
    `UPDATE mio_material_groups SET created_at=
      CASE WHEN id=$1 THEN '2026-11-20T00:00:00.123456Z' ELSE '2026-11-20T00:00:00.123455Z' END::timestamptz
      WHERE id IN ($1,$2)`,
    [id, older.groupId],
  );
  const firstPage = await call('/groups?limit=1');
  expect(firstPage.status).toBe(200);
  const first = (await firstPage.json()) as Awaited<ReturnType<typeof f.service.groups>>;
  expect(first.items).toEqual([result.group]);
  expect(first.items[0]!.coverMaterials).toEqual([]);
  expect(JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString())).toEqual({
    createdAt: '2026-11-20T00:00:00.123456Z',
    id,
  });
  const nextPage = await call(`/groups?limit=1&cursor=${first.nextCursor}`);
  expect(nextPage.status).toBe(200);
  expect(await nextPage.json()).toMatchObject({
    items: [{ groupId: older.groupId }],
    nextCursor: null,
  });
  expect((await call(`/groups/${id}`, 'GET', undefined, { cookie: 'session=other' })).status).toBe(
    404,
  );
  expect((await call(`/groups/${id}`, 'DELETE')).status).toBe(405);
  const detail = await call(`/groups/${id}`);
  expect(detail.headers.get('cache-control')).toBe('no-store');
  expect(detail.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
  const renamed = await call(`/groups/${id}`, 'PATCH', { revision: 1, name: 'Confirmed' });
  expect(renamed.status).toBe(200);
  expect(await renamed.json()).toMatchObject({ name: 'Confirmed', revision: 2 });
  const operation = await call(`/operations/${result.operation.operationId}`);
  expect(await operation.json()).toMatchObject({
    operationId: result.operation.operationId,
    state: 'succeeded',
  });
  const group = await f.store.ownedGroup(f.actor.userId, id);
  const upstreamGroupId = await f.upstreamGroup(id);
  if (!upstreamGroupId) throw new Error('fixture group binding missing');
  f.add(upstreamGroupId);
  expect((await call(`/groups/${id}/sync`, 'POST', {})).status).toBe(200);
  const row = (await f.store.materials(f.actor.userId, id, 20))[0]!;
  const upstreamCalls = f.transport.mock.calls.length;
  const groups = (await (await call('/groups')).json()) as Awaited<
    ReturnType<typeof f.service.groups>
  >;
  expect(groups.items.map((item) => item.coverMaterials)).toEqual([
    [{ materialId: row.id, assetType: 'image' }],
    [],
  ]);
  const other = await call('/groups', 'GET', undefined, { cookie: 'session=other' });
  expect(await other.json()).toEqual({ items: [], nextCursor: null });
  expect(f.transport).toHaveBeenCalledTimes(upstreamCalls);
  f.override(async (action) =>
    action === 'GetAsset' ? envelope(action, {}, 403, 'Forbidden') : undefined,
  );
  const forbidden = await call(`/items/${row.id}/refresh`, 'POST', {});
  expect(forbidden.status).toBe(403);
  expect(await forbidden.json()).toEqual({
    error: {
      code: 'PROVIDER_RESOURCE_FORBIDDEN',
      message: 'PROVIDER_RESOURCE_FORBIDDEN',
      requestId: forbidden.headers.get('x-request-id'),
    },
  });
  const limited = await call(`/items/${row.id}/refresh`, 'POST', {});
  expect(limited.status).toBe(429);
  expect(await limited.json()).toMatchObject({
    error: { code: 'MATERIAL_QUERY_LIMITED', message: 'MATERIAL_QUERY_LIMITED' },
  });
  expect(limited.headers.get('retry-after')).toBe('4');
  const denied = await call(`/items/${row.id}/refresh`, 'POST', {
    url: 'https://untrusted.example',
  });
  expect(denied.status).toBe(400);
  expect(await denied.json()).toMatchObject({
    error: { code: 'BODY_INVALID', message: 'BODY_INVALID', requestId: expect.any(String) },
  });
  await f.pool.query(
    `UPDATE mio_material_asset_bindings SET next_query_at=NULL
     WHERE material_id=$1 AND supplier_id='33'`,
    [row.id],
  );
  f.override(async (action) =>
    action === 'GetAsset'
      ? Response.json({ error: { message: '供应商线路不存在' } }, { status: 404 })
      : undefined,
  );
  const gateway = await call(`/items/${row.id}/refresh`, 'POST', {});
  expect(gateway.status).toBe(503);
  expect(await gateway.json()).toEqual({
    error: {
      code: 'UPSTREAM_REJECTED',
      message: '供应商线路不存在',
      requestId: gateway.headers.get('x-request-id'),
    },
  });
  expect((await f.store.ownedMaterial(f.actor.userId, row.id)).state).toBe(row.state);
  expect(
    (
      await call(`/items/${row.id}/delete`, 'POST', {
        requestId: randomUUID(),
        revision: row.revision,
        scope: 'local',
      })
    ).status,
  ).toBe(200);
  const blockedDelete = await call(`/groups/${id}/delete`, 'POST', {
    requestId: randomUUID(),
    revision: group.revision,
    scope: 'upstream',
  });
  expect(blockedDelete.status).toBe(409);
  expect(await blockedDelete.json()).toMatchObject({ error: { code: 'RESOURCE_IN_USE' } });
  const tombstone = (
    await f.pool.query<{ upstream_asset_id: string; state: string }>(
      `SELECT upstream_asset_id,state FROM mio_material_asset_bindings
       WHERE owner_id=$1 AND material_id=$2 AND supplier_id='33'
       ORDER BY created_at DESC LIMIT 1`,
      [f.actor.userId, row.id],
    )
  ).rows[0];
  const upstreamAssetId = tombstone?.upstream_asset_id;
  expect(upstreamAssetId).toBeDefined();
  expect(tombstone?.state).toBe('deleted');
  expect(f.items.has(upstreamAssetId!)).toBe(true);
  expect(f.groups.has(upstreamGroupId)).toBe(true);
  expect((await f.store.ownedGroup(f.actor.userId, id)).state).toBe('ready');
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=DeleteAssetGroup')),
  ).toHaveLength(0);
  const deleteBody = { requestId: randomUUID(), revision: group.revision, scope: 'upstream' };
  const deletePath = `/groups/${id}/delete`;
  for (const confirmCascade of ['true', 1, null, {}])
    expect((await call(deletePath, 'POST', { ...deleteBody, confirmCascade })).status).toBe(400);
  expect((await call(deletePath, 'POST', { ...deleteBody, confirmCascade: false })).status).toBe(
    409,
  );
  expect(
    (await call(deletePath, 'POST', { ...deleteBody, scope: 'local', confirmCascade: true }))
      .status,
  ).toBe(400);
  expect(
    (await call(`/items/${row.id}/delete`, 'POST', { ...deleteBody, confirmCascade: false }))
      .status,
  ).toBe(400);
  const confirmed = { ...deleteBody, confirmCascade: true };
  expect(
    (await call(deletePath, 'POST', { ...confirmed, upstreamGroupId: 'spoofed' })).status,
  ).toBe(400);
  expect(
    (await call(deletePath, 'POST', confirmed, { origin: 'https://evil.example' })).status,
  ).toBe(403);
  expect((await call(deletePath, 'POST', confirmed, { cookie: 'session=other' })).status).toBe(404);
  expect((await call(deletePath, 'POST', confirmed, { cookie: '' })).status).toBe(401);
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=DeleteAssetGroup')),
  ).toHaveLength(0);

  f.add(upstreamGroupId, 2);
  expect((await call(`/groups/${id}/sync`, 'POST', {})).status).toBe(200);
  const deleted = await call(deletePath, 'POST', confirmed);
  expect(deleted.status).toBe(200);
  const deletion = (await deleted.json()) as {
    operation: { operationId: string; resultLocalId: string };
  };
  expect(deletion).toMatchObject({
    operation: { kind: 'delete_group_upstream', state: 'succeeded', resultLocalId: id },
  });
  expect(await (await call(deletePath, 'POST', confirmed)).json()).toEqual(deletion);
  expect((await call(deletePath, 'POST', deleteBody)).status).toBe(409);
  expect((await call(`/groups/${id}`)).status).toBe(404);
  expect(f.groups.has(upstreamGroupId)).toBe(false);
  expect(f.items.size).toBe(0);
  expect(await (await call(`/operations/${deletion.operation.operationId}`)).json()).toEqual(
    deletion.operation,
  );
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=DeleteAssetGroup')),
  ).toHaveLength(1);
});

it('pages equal-microsecond rows without dropping records or exposing database cursors', async () => {
  const f = await materialFixture();
  onTestFinished(() => f.close());
  const group = await f.create();
  for (let i = 1; i <= 5; i++) f.add(group.upstreamId, i);
  await f.service.sync(f.actor, group.groupId);
  await f.pool.query(
    "UPDATE mio_materials SET created_at='2026-11-20T00:00:00.123456Z' WHERE group_id=$1",
    [group.groupId],
  );
  let cursor: string | undefined;
  const ids: string[] = [];
  do {
    const result = await f.service.materials(f.actor, group.groupId, 2, cursor);
    ids.push(...result.items.map((row) => row.materialId));
    cursor = result.nextCursor ?? undefined;
  } while (cursor);
  expect(ids).toHaveLength(5);
  expect(new Set(ids).size).toBe(5);
  // Distinct PostgreSQL microseconds that collapse to the same JS millisecond remain ordered.
  await f.pool.query(
    "UPDATE mio_materials m SET created_at='2026-11-20T00:00:00.123'::timestamptz + (substring(b.upstream_asset_id from 20 for 1)::int * interval '1 microsecond') FROM mio_material_asset_bindings b WHERE b.material_id=m.id AND m.group_id=$1",
    [group.groupId],
  );
  cursor = undefined;
  const distinct: string[] = [];
  do {
    const result = await f.service.materials(f.actor, group.groupId, 2, cursor);
    distinct.push(...result.items.map((row) => row.name));
    cursor = result.nextCursor ?? undefined;
  } while (cursor);
  expect(distinct).toEqual(['Item 5', 'Item 4', 'Item 3', 'Item 2', 'Item 1']);
});
