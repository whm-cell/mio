import { randomUUID } from 'node:crypto';
import { sha256Utf8 } from '@mio/foundation/hash';
import { afterEach, expect, it, vi } from 'vitest';
import { materialFixture, envelope } from './fixture.ts';
import type { MaterialFixture } from './fixture.ts';
import { createMaterialStore } from '../../src/materials/store.ts';
import { createMaterialService } from '../../src/materials/service.ts';
import { createMaterialUpstream } from '../../src/integrations/onelink/materials.ts';

const fixtures: MaterialFixture[] = [];
async function fixture() {
  const f = await materialFixture();
  fixtures.push(f);
  return f;
}

async function addLocalMaterial(f: MaterialFixture, groupId: string, name = 'Local source') {
  const assetId = randomUUID();
  const materialId = randomUUID();
  const rawKey = `mio/raw/${assetId}/${randomUUID()}`;
  await f.pool.query(
    `INSERT INTO mio_assets(
       id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at
     ) VALUES($1,$2,$3,'image/png',1,$4,$5,'ready','etag-local',now()+interval '1 day')`,
    [assetId, f.actor.userId, `${name}.png`, `mio/staging/${assetId}`, rawKey],
  );
  await f.pool.query(
    `INSERT INTO mio_materials(
       id,owner_id,provider_type,group_id,source_asset_id,asset_type,name,state,raw_snapshot,
       registration_credential_version,upstream_status
     ) VALUES($1,$2,'onelink',$3,$4,'image',$5,'active',$6::jsonb,1,'Active')`,
    [
      materialId,
      f.actor.userId,
      groupId,
      assetId,
      name,
      JSON.stringify({
        version: 1,
        rawKey,
        rawEtag: 'etag-local',
        size: 1,
        contentType: 'image/png',
      }),
    ],
  );
  return materialId;
}
type VideoMaterialPreparation = {
  supplierId: string | null;
  deadlineAt: string;
  healedMaterialIds: string[];
};
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(fixtures.splice(0).map((f) => f.close()));
});

it('creates with account credentials without catalog/model admission, rotates without changing ownership and reads locally offline', async () => {
  const f = await fixture();
  const snapshot = await f.provider.snapshotAccount(f.actor.userId);
  expect(f.provider.openAccountSnapshot(f.actor.userId, snapshot)).toBe(
    'synthetic-material-private-key',
  );
  expect(() => f.provider.openAccountSnapshot('other-owner', snapshot)).toThrow();
  const group = await f.create();
  const open = vi.spyOn(f.provider, 'openAccountSnapshot');
  const before = f.transport.mock.calls.length;
  expect(await f.service.group(f.actor, group.groupId)).toMatchObject({
    groupId: group.groupId,
    state: 'ready',
  });
  expect(await f.service.groups(f.actor, undefined, 20)).toMatchObject({
    items: [{ groupId: group.groupId }],
    nextCursor: null,
  });
  expect(open).not.toHaveBeenCalled();
  expect(f.transport).toHaveBeenCalledTimes(before);
  await f.provider.save(f.actor, (await f.provider.get(f.actor))!.revision, 'rotated-material-key');
  await f.service.sync(f.actor, group.groupId);
  expect(f.transport.mock.calls.at(-1)![1]?.headers).toMatchObject({
    authorization: 'Bearer rotated-material-key',
  });
  expect((await f.store.ownedGroup(f.actor.userId, group.groupId)).provider_config_id).toBe(
    snapshot.providerConfigId,
  );
  await f.pool.query(
    "UPDATE mio_provider_configs SET credential_auth_state='rejected' WHERE id=$1",
    [snapshot.providerConfigId],
  );
  await expect(f.service.sync(f.actor, group.groupId)).rejects.toMatchObject({
    code: 'PROVIDER_UNAVAILABLE',
  });
  expect(await f.service.group(f.actor, group.groupId)).toHaveProperty('state', 'ready');
});

it('deduplicates same request and input, rejects different input and never discovers or rebinds a globally colliding group', async () => {
  const f = await fixture();
  const request = randomUUID();
  const [a, b] = await Promise.all([
    f.service.createGroup(f.actor, request, 'Same'),
    f.service.createGroup(f.actor, request, 'Same'),
  ]);
  expect(a.operation.operationId).toBe(b.operation.operationId);
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=CreateAssetGroup')),
  ).toHaveLength(1);
  await expect(f.service.createGroup(f.actor, request, 'Different')).rejects.toMatchObject({
    code: 'IDEMPOTENCY_CONFLICT',
  });
  const existing = (await f.service.groups(f.actor, undefined, 20)).items[0]!;
  const upstream = await f.upstreamGroup(existing.groupId);
  if (!upstream) throw new Error('fixture group binding missing');
  const other = { userId: randomUUID(), sessionId: 'other' };
  await f.provider.save(other, 0, 'other-synthetic-key');
  f.override(async (action) =>
    action === 'CreateAssetGroup' ? envelope(action, { Id: upstream }) : undefined,
  );
  const collision = await f.service.createGroup(other, randomUUID(), 'Private');
  expect(collision.operation).toMatchObject({
    state: 'unknown',
    errorCode: 'UPSTREAM_RESOURCE_COLLISION',
  });
  expect(collision).not.toHaveProperty('group');
  await expect(f.service.group(other, existing.groupId)).rejects.toMatchObject({
    code: 'MATERIAL_NOT_FOUND',
  });
  expect(
    (
      await f.pool.query(
        `SELECT g.owner_id FROM mio_material_groups g
         JOIN mio_material_group_bindings b ON b.group_id=g.id
         WHERE b.upstream_group_id=$1`,
        [upstream],
      )
    ).rows,
  ).toEqual([{ owner_id: f.actor.userId }]);
});

it('persists creation intention, blocks local removal in flight, and leaves post-response database failure unknown without replay', async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.override(async (action) => {
    if (action === 'CreateAssetGroup') {
      entered.resolve();
      await release.promise;
    }
    return;
  });
  const request = randomUUID();
  const creating = f.service.createGroup(f.actor, request, 'In flight');
  await entered.promise;
  const row = (
    await f.pool.query('SELECT * FROM mio_material_groups WHERE owner_id=$1', [f.actor.userId])
  ).rows[0];
  await expect(
    f.service.remove(f.actor, 'group', row.id, randomUUID(), row.revision, 'local'),
  ).rejects.toMatchObject({ code: 'MATERIAL_BUSY' });
  vi.spyOn(f.store, 'finishCreate').mockRejectedValueOnce(new Error('PG_COMMIT_LOST'));
  release.resolve();
  const result = await creating;
  expect(result.operation.state).toBe('unknown');
  const count = f.transport.mock.calls.length;
  expect((await f.service.createGroup(f.actor, request, 'In flight')).operation.state).toBe(
    'unknown',
  );
  expect(await f.service.operation(f.actor, result.operation.operationId)).toHaveProperty(
    'state',
    'succeeded',
  );
  expect(f.transport).toHaveBeenCalledTimes(count + 1);
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=CreateAssetGroup')),
  ).toHaveLength(1);
});

it('keeps lost-ID create unknown over restart and does not auto-submit when its lease expires', async () => {
  const f = await fixture();
  const credential = await f.provider.snapshotAccount(f.actor.userId);
  const { operation } = await f.store.beginCreate(
    f.actor.userId,
    randomUUID(),
    'a'.repeat(64),
    'Crash',
    credential,
    '33',
  );
  await f.pool.query(
    "UPDATE mio_material_operations SET lease_until=now()-interval '1 second' WHERE id=$1",
    [operation.id],
  );
  const before = f.transport.mock.calls.length;
  const restarted = createMaterialService(
    await createMaterialStore(f.database.url),
    f.provider,
    createMaterialUpstream(f.transport),
  );
  try {
    expect(await restarted.operation(f.actor, operation.id)).toMatchObject({
      state: 'unknown',
      errorCode: 'UPSTREAM_RESULT_UNKNOWN',
    });
  } finally {
    await restarted.close();
  }
  expect(f.transport).toHaveBeenCalledTimes(before);
  expect((await f.store.ownedGroup(f.actor.userId, operation.target_group_id!)).state).toBe(
    'unknown',
  );
});

it('syncs only one owned group and one bounded page, preserves missing-page records and local tombstones', async () => {
  const f = await fixture();
  const group = await f.create();
  for (let i = 1; i <= 101; i++) f.add(group.upstreamId, i);
  const first = await f.service.sync(f.actor, group.groupId);
  expect(first).toMatchObject({
    group: { materialCount: 100 },
    syncedCount: 100,
    nextCursor: '2',
  });
  const list = f.transport.mock.calls.find(([url]) => String(url).includes('Action=ListAssets'))!;
  expect(JSON.parse(String(list[1]?.body))).toEqual({
    Filter: { GroupIds: [group.upstreamId] },
    PageNumber: 1,
    PageSize: 100,
  });
  expect(await f.service.sync(f.actor, group.groupId, '2')).toMatchObject({
    group: { materialCount: 101 },
    syncedCount: 1,
    nextCursor: null,
  });
  const all = (await f.service.materials(f.actor, group.groupId, 100)).items;
  expect(all).toHaveLength(100);
  await f.service.remove(
    f.actor,
    'material',
    all[0]!.materialId,
    randomUUID(),
    all[0]!.revision,
    'local',
  );
  expect(await f.service.sync(f.actor, group.groupId)).toMatchObject({
    group: { materialCount: 100 },
  });
  expect(await f.service.group(f.actor, group.groupId)).toMatchObject({ materialCount: 100 });
  expect((await f.service.groups(f.actor, undefined, 20)).items).toMatchObject([
    { materialCount: 100 },
  ]);
  expect(await f.service.rename(f.actor, group.groupId, group.revision, 'Renamed')).toMatchObject({
    materialCount: 100,
  });
  await expect(f.service.material(f.actor, all[0]!.materialId)).rejects.toMatchObject({
    code: 'MATERIAL_NOT_FOUND',
  });
  await f.service.sync(f.actor, group.groupId, '2');
  expect(
    (await f.pool.query('SELECT state FROM mio_materials WHERE id=$1', [all[0]!.materialId]))
      .rows[0].state,
  ).toBe('deleted');
  const other = { userId: 'other', sessionId: 'other' };
  const before = f.transport.mock.calls.length;
  await expect(f.service.sync(other, group.groupId)).rejects.toMatchObject({
    code: 'MATERIAL_NOT_FOUND',
  });
  expect(f.transport).toHaveBeenCalledTimes(before);
});

it('rejects a wrong group and rolls back mixed writes on an upstream ID collision', async () => {
  const f = await fixture();
  const one = await f.create();
  const two = await f.create();
  const upstream = f.add(one.upstreamId);
  await f.service.sync(f.actor, one.groupId);
  const existing = f.add(two.upstreamId, 2);
  await f.service.sync(f.actor, two.groupId);
  const before = await f.store.materials(f.actor.userId, two.groupId, 20);
  f.override(async (action) =>
    action === 'ListAssets'
      ? envelope(action, {
          Items: [
            {
              Id: upstream,
              GroupId: one.upstreamId,
              Name: 'Wrong',
              AssetType: 'Image',
              Status: 'Active',
            },
          ],
          PageNumber: 1,
          PageSize: 100,
          TotalCount: 1,
        })
      : undefined,
  );
  await expect(f.service.sync(f.actor, two.groupId)).rejects.toMatchObject({
    code: 'UPSTREAM_RESPONSE_INVALID',
  });
  f.override(async (action) =>
    action === 'ListAssets'
      ? envelope(action, {
          Items: [
            {
              ...f.items.get(existing)!,
              Name: 'Would have been updated',
            },
            {
              Id: 'asset-00000000000000-abcde',
              GroupId: two.upstreamId,
              Name: 'Would have been inserted',
              AssetType: 'Image',
              Status: 'Active',
            },
            {
              Id: upstream,
              GroupId: two.upstreamId,
              Name: 'Collision',
              AssetType: 'Image',
              Status: 'Active',
            },
          ],
          PageNumber: 1,
          PageSize: 100,
          TotalCount: 3,
        })
      : undefined,
  );
  await expect(f.service.sync(f.actor, two.groupId)).rejects.toMatchObject({
    code: 'UPSTREAM_RESOURCE_COLLISION',
  });
  expect(await f.store.materials(f.actor.userId, two.groupId, 20)).toEqual(before);
  expect((await f.service.materials(f.actor, one.groupId, 20)).items).toHaveLength(1);
});

it('commits an upstream identity to only one owner when two groups sync it concurrently', async () => {
  const f = await fixture();
  const one = await f.create();
  const other = { userId: randomUUID(), sessionId: 'other' };
  await f.provider.save(other, 0, 'synthetic-material-other-key');
  const two = (await f.service.createGroup(other, randomUUID(), 'Other group')).group!;
  const upstream = 'asset-00000000000001-abcde';
  const listReady = Promise.withResolvers<void>();
  let listing = 0;
  f.override(async (action, body) => {
    if (action !== 'ListAssets') return;
    const { GroupIds } = body.Filter as { GroupIds: string[] };
    if (++listing === 2) listReady.resolve();
    await listReady.promise;
    return envelope(action, {
      Items: [
        {
          Id: upstream,
          GroupId: GroupIds[0],
          Name: 'Contended',
          AssetType: 'Image',
          Status: 'Active',
        },
      ],
      PageNumber: 1,
      PageSize: 100,
      TotalCount: 1,
    });
  });
  const outcomes = await Promise.allSettled([
    f.service.sync(f.actor, one.groupId).finally(listReady.resolve),
    f.service.sync(other, two.groupId).finally(listReady.resolve),
  ]);
  expect(listing).toBe(2);
  const winner = outcomes.findIndex((outcome) => outcome.status === 'fulfilled');
  expect(winner).toBeGreaterThanOrEqual(0);
  expect(outcomes[1 - winner]).toMatchObject({
    status: 'rejected',
    reason: { code: 'UPSTREAM_RESOURCE_COLLISION' },
  });
  expect(
    (
      await f.pool.query(
        `SELECT m.owner_id,m.group_id FROM mio_materials m
         JOIN mio_material_asset_bindings b ON b.material_id=m.id
         WHERE b.upstream_asset_id=$1`,
        [upstream],
      )
    ).rows,
  ).toEqual([
    winner === 0
      ? { owner_id: f.actor.userId, group_id: one.groupId }
      : { owner_id: other.userId, group_id: two.groupId },
  ]);
});

it('validates a late sync lease in the same transaction as all writes and does not resurrect local removal', async () => {
  const f = await fixture();
  const group = await f.create();
  f.add(group.upstreamId);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.override(async (action) => {
    if (action === 'ListAssets') {
      entered.resolve();
      await release.promise;
    }
    return;
  });
  const syncing = f.service.sync(f.actor, group.groupId);
  await entered.promise;
  await expect(
    f.service.rename(f.actor, group.groupId, group.revision, 'Race'),
  ).rejects.toMatchObject({ code: 'MATERIAL_BUSY' });
  await f.pool.query(
    "UPDATE mio_material_groups SET sync_lease_until=now()-interval '1 second' WHERE id=$1",
    [group.groupId],
  );
  expect(
    await f.service.remove(f.actor, 'group', group.groupId, randomUUID(), group.revision, 'local'),
  ).toMatchObject({
    group: {
      state: 'deleted',
      materialCount: 0,
      lastSyncStatus: 'failed',
      lastSyncErrorCode: 'MATERIAL_SYNC_LEASE_EXPIRED',
    },
  });
  release.resolve();
  await expect(syncing).rejects.toMatchObject({ code: 'MATERIAL_OPERATION_SUPERSEDED' });
  expect(
    (await f.pool.query('SELECT count(*) FROM mio_materials WHERE group_id=$1', [group.groupId]))
      .rows[0].count,
  ).toBe('0');
  expect(
    (
      await f.pool.query('SELECT state,last_sync_status FROM mio_material_groups WHERE id=$1', [
        group.groupId,
      ])
    ).rows[0],
  ).toMatchObject({ state: 'deleted' });
});

it('reports expired sync locally and fences its response from the next rename lease', async () => {
  const f = await fixture();
  const group = await f.create();
  const prior = (await f.service.sync(f.actor, group.groupId)).group;
  expect(prior.lastSyncedAt).toEqual(expect.any(String));
  f.add(group.upstreamId);
  const listStarted = Promise.withResolvers<void>();
  const finishList = Promise.withResolvers<void>();
  const renameStarted = Promise.withResolvers<void>();
  const finishRename = Promise.withResolvers<void>();
  f.override(async (action) => {
    if (action === 'ListAssets') {
      listStarted.resolve();
      await finishList.promise;
    }
    if (action === 'UpdateAssetGroup') {
      renameStarted.resolve();
      await finishRename.promise;
    }
  });
  const syncing = f.service.sync(f.actor, group.groupId);
  let renaming: Promise<unknown> | undefined;
  try {
    await listStarted.promise;
    expect(await f.service.group(f.actor, group.groupId)).toMatchObject({
      lastSyncStatus: 'running',
      lastSyncedAt: prior.lastSyncedAt,
    });
    await f.pool.query(
      "UPDATE mio_material_groups SET sync_lease_until=now()-interval '1 second' WHERE id=$1",
      [group.groupId],
    );
    const expired = {
      lastSyncStatus: 'failed',
      lastSyncErrorCode: 'MATERIAL_SYNC_LEASE_EXPIRED',
      lastSyncedAt: prior.lastSyncedAt,
    };
    const calls = f.transport.mock.calls.length;
    expect(await f.service.group(f.actor, group.groupId)).toMatchObject(expired);
    expect((await f.service.groups(f.actor, undefined, 20)).items).toMatchObject([expired]);
    expect(f.transport).toHaveBeenCalledTimes(calls);

    renaming = f.service.rename(f.actor, group.groupId, group.revision, 'New lease');
    await renameStarted.promise;
    expect(await f.service.group(f.actor, group.groupId)).toMatchObject(expired);
    finishList.resolve();
    await expect(syncing).rejects.toMatchObject({ code: 'MATERIAL_OPERATION_SUPERSEDED' });
    await expect(f.service.sync(f.actor, group.groupId)).rejects.toMatchObject({
      code: 'MATERIAL_BUSY',
    });
    finishRename.resolve();
    expect(await renaming).toMatchObject({ ...expired, name: 'New lease' });
    expect(await f.service.materials(f.actor, group.groupId, 20)).toMatchObject({ items: [] });
  } finally {
    finishList.resolve();
    finishRename.resolve();
    await Promise.allSettled([syncing, renaming]);
  }
});

it('claims revision before remote rename and refuses stale revision without remote side effects', async () => {
  const f = await fixture();
  const group = await f.create();
  const beforeSync = await f.store.ownedGroup(f.actor.userId, group.groupId);
  const renamed = await f.service.rename(f.actor, group.groupId, group.revision, 'Renamed');
  expect(renamed).toMatchObject({ name: 'Renamed', revision: 2, lastSyncStatus: null });
  expect(f.groups.get(group.upstreamId)).toBe('Renamed');
  const before = f.transport.mock.calls.length;
  await expect(f.service.rename(f.actor, group.groupId, 1, 'Old')).rejects.toMatchObject({
    code: 'REVISION_CONFLICT',
  });
  expect(f.transport).toHaveBeenCalledTimes(before);
  f.override(async (action) => {
    if (action === 'UpdateAssetGroup') throw new Error('SOCKET_LOST');
    return;
  });
  await expect(f.service.rename(f.actor, group.groupId, 2, 'Unknown')).rejects.toMatchObject({
    code: 'UPSTREAM_RESULT_UNKNOWN',
  });
  expect(await f.service.group(f.actor, group.groupId)).toMatchObject({
    name: 'Renamed',
    revision: 2,
    lastSyncStatus: null,
    lastSyncErrorCode: null,
    lastSyncedAt: null,
  });
  expect(await f.store.ownedGroup(f.actor.userId, group.groupId)).toMatchObject({
    last_sync_attempt_at: beforeSync.last_sync_attempt_at,
    sync_cursor: beforeSync.sync_cursor,
    sync_lease_id: null,
  });
});

it.each(['sync', 'removal', 'group deleting', 'newer refresh'])(
  'discards a late refresh after %s without taking or releasing a group lease',
  async (change) => {
    const f = await fixture(),
      group = await f.create();
    const remote = f.add(group.upstreamId, 1, 'Processing');
    await f.service.sync(f.actor, group.groupId);
    const [row] = await f.store.materials(f.actor.userId, group.groupId, 10);
    const reading = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    f.override(async (action) => {
      if (action !== 'GetAsset') return;
      const item = { ...f.items.get(remote)! };
      reading.resolve();
      await release.promise;
      return envelope(action, item);
    });
    const late = f.service.refresh(f.actor, row!.id);
    try {
      await reading.promise;
      f.override(undefined);
      f.items.get(remote)!.Status = 'Active';
      if (change === 'sync') await f.service.sync(f.actor, group.groupId);
      if (change === 'removal')
        await f.service.remove(f.actor, 'material', row!.id, randomUUID(), row!.revision, 'local');
      if (change === 'group deleting')
        await f.pool.query("UPDATE mio_material_groups SET state='deleting' WHERE id=$1", [
          group.groupId,
        ]);
      if (change === 'newer refresh') {
        await f.pool.query(
          "UPDATE mio_material_asset_bindings SET next_query_at=clock_timestamp()-interval '1 second' WHERE material_id=$1",
          [row!.id],
        );
        expect((await f.service.refresh(f.actor, row!.id)).state).toBe('active');
      }
    } finally {
      release.resolve();
    }
    await expect(late).rejects.toMatchObject({ code: 'MATERIAL_OPERATION_SUPERSEDED' });
    const saved = await f.pool.query('SELECT state, revision FROM mio_materials WHERE id=$1', [
      row!.id,
    ]);
    expect(saved.rows[0]).toEqual({
      state:
        change === 'removal' ? 'deleted' : change === 'group deleting' ? 'processing' : 'active',
      revision: row!.revision + (change === 'group deleting' ? 0 : 1),
    });
  },
);

it('preserves a real sync failure summary through successful and failed rename and refresh attempts', async () => {
  const f = await fixture();
  const group = await f.create();
  f.add(group.upstreamId);
  const first = (await f.service.sync(f.actor, group.groupId)).group;
  const row = (await f.store.materials(f.actor.userId, group.groupId, 20))[0]!;
  f.override(async (action) =>
    action === 'ListAssets' ? envelope(action, {}, 429, 'RateLimit') : undefined,
  );
  await expect(f.service.sync(f.actor, group.groupId, '2')).rejects.toMatchObject({
    code: 'UPSTREAM_RATE_LIMITED',
  });
  const failed = await f.store.ownedGroup(f.actor.userId, group.groupId);
  const summary = {
    lastSyncStatus: 'failed',
    lastSyncErrorCode: 'UPSTREAM_RATE_LIMITED',
    lastSyncedAt: first.lastSyncedAt,
  };
  f.override(undefined);
  const renamed = await f.service.rename(f.actor, group.groupId, group.revision, 'After failure');
  expect(renamed).toMatchObject(summary);
  expect(await f.service.refresh(f.actor, row.id)).toMatchObject({ state: 'active' });
  await f.pool.query(
    'UPDATE mio_material_asset_bindings SET next_query_at=NULL WHERE material_id=$1',
    [row.id],
  );
  f.override(async (action) =>
    ['GetAsset', 'UpdateAssetGroup'].includes(action)
      ? envelope(action, {}, 403, 'AccessDenied')
      : undefined,
  );
  await expect(
    f.service.rename(f.actor, group.groupId, renamed.revision, 'Denied'),
  ).rejects.toMatchObject({
    code: 'PROVIDER_RESOURCE_FORBIDDEN',
  });
  await expect(f.service.refresh(f.actor, row.id)).rejects.toMatchObject({
    code: 'PROVIDER_RESOURCE_FORBIDDEN',
  });
  expect(await f.service.group(f.actor, group.groupId)).toMatchObject(summary);
  expect(await f.store.ownedGroup(f.actor.userId, group.groupId)).toMatchObject({
    sync_cursor: '2',
    last_sync_attempt_at: failed.last_sync_attempt_at,
    sync_lease_id: null,
    sync_lease_until: null,
  });
});

it('stores exact supplier failure and projects only historically observed Failed rows from unknown', async () => {
  const f = await fixture();
  const group = await f.create();
  const failed = f.add(group.upstreamId, 1, 'Failed');
  const unknown = f.add(group.upstreamId, 2, 'FutureStatus');
  const rejected = f.add(group.upstreamId, 3, 'Rejected');
  await f.service.sync(f.actor, group.groupId);
  const rows = await f.store.materials(f.actor.userId, group.groupId, 20);
  const bindings = (
    await f.pool.query<{ material_id: string; upstream_asset_id: string }>(
      `SELECT material_id,upstream_asset_id FROM mio_material_asset_bindings
       WHERE supplier_id='33' AND upstream_asset_id=ANY($1::text[])`,
      [[failed, unknown, rejected]],
    )
  ).rows;
  const byUpstream = new Map(bindings.map((item) => [item.upstream_asset_id, item.material_id]));
  const failedRow = rows.find((item) => item.id === byUpstream.get(failed))!;
  const unknownRow = rows.find((item) => item.id === byUpstream.get(unknown))!;
  const rejectedRow = rows.find((item) => item.id === byUpstream.get(rejected))!;
  expect(failedRow).toMatchObject({ state: 'failed', error_code: 'UPSTREAM_MATERIAL_FAILED' });
  expect(unknownRow).toMatchObject({ state: 'unknown', error_code: null });
  expect(rejectedRow).toMatchObject({ state: 'rejected', error_code: null });
  for (const id of [failedRow.id, unknownRow.id]) {
    await f.pool.query(
      "UPDATE mio_materials SET state='unknown',upstream_status='Failed',error_code=$2 WHERE id=$1",
      [id, id === unknownRow.id ? 'UPSTREAM_RESULT_UNKNOWN' : null],
    );
  }
  const expected = { state: 'failed', errorCode: 'UPSTREAM_MATERIAL_FAILED' };
  expect(await f.service.material(f.actor, failedRow.id)).toMatchObject(expected);
  expect((await f.service.materials(f.actor, group.groupId, 20)).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ materialId: failedRow.id, ...expected }),
      expect.objectContaining({
        materialId: unknownRow.id,
        state: 'unknown',
        errorCode: 'UPSTREAM_RESULT_UNKNOWN',
      }),
    ]),
  );
  // A later observation also replaces the old classification and clears its local error.
  f.items.get(failed)!.Status = 'Active';
  f.items.get(unknown)!.Status = 'Failed';
  await f.service.sync(f.actor, group.groupId);
  expect(await f.service.material(f.actor, failedRow.id)).toMatchObject({
    state: 'active',
    errorCode: null,
  });
  expect(await f.store.ownedMaterial(f.actor.userId, unknownRow.id)).toMatchObject({
    state: 'failed',
    error_code: expected.errorCode,
  });
});

it('refreshes under persistent cooldown, preserves 403 resources and only marks exact 404 after group access', async () => {
  const f = await fixture();
  const group = await f.create();
  const upstream = f.add(group.upstreamId);
  await f.service.sync(f.actor, group.groupId);
  const row = (await f.store.materials(f.actor.userId, group.groupId, 20))[0]!;
  f.override(async (action) =>
    action === 'GetAsset' ? envelope(action, {}, 403, 'AccessDenied') : undefined,
  );
  await expect(f.service.refresh(f.actor, row.id)).rejects.toMatchObject({
    status: 403,
    code: 'PROVIDER_RESOURCE_FORBIDDEN',
  });
  const calls = f.transport.mock.calls.length;
  await expect(f.service.refresh(f.actor, row.id)).rejects.toMatchObject({
    status: 429,
    code: 'MATERIAL_QUERY_LIMITED',
  });
  expect(f.transport).toHaveBeenCalledTimes(calls);
  expect(await f.service.material(f.actor, row.id)).toHaveProperty('state', 'active');
  expect((await f.provider.snapshotAccount(f.actor.userId)).credentialVersion).toBe(1);
  const restarted = createMaterialService(
    await createMaterialStore(f.database.url),
    f.provider,
    createMaterialUpstream(f.transport),
  );
  try {
    await expect(restarted.refresh(f.actor, row.id)).rejects.toMatchObject({ status: 429 });
  } finally {
    await restarted.close();
  }
  await f.pool.query(
    'UPDATE mio_material_asset_bindings SET next_query_at=NULL WHERE material_id=$1',
    [row.id],
  );
  f.override(undefined);
  f.items.delete(upstream);
  expect(await f.service.refresh(f.actor, row.id)).toMatchObject({
    state: 'active',
    errorCode: 'UPSTREAM_RESOURCE_NOT_FOUND',
  });
  expect(
    (
      await f.pool.query(
        `SELECT state FROM mio_material_asset_bindings
         WHERE material_id=$1 AND supplier_id='33' ORDER BY created_at DESC LIMIT 1`,
        [row.id],
      )
    ).rows,
  ).toEqual([{ state: 'invalidated' }]);
});

it('keeps local deletion offline and rejects nonempty group deletion without implicit cascade', async () => {
  const f = await fixture();
  const group = await f.create();
  f.add(group.upstreamId);
  await f.service.sync(f.actor, group.groupId);
  const before = f.transport.mock.calls.length;
  await expect(
    f.service.remove(f.actor, 'group', group.groupId, randomUUID(), group.revision, 'local'),
  ).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
  const row = (await f.store.materials(f.actor.userId, group.groupId, 20))[0]!;
  await f.service.remove(f.actor, 'material', row.id, randomUUID(), row.revision, 'local');
  await f.service.remove(f.actor, 'group', group.groupId, randomUUID(), group.revision, 'local');
  expect(f.transport).toHaveBeenCalledTimes(before);
  expect(f.items.size).toBe(1);
  expect(f.groups.size).toBe(1);
});

it('settles cross-line group deletion locally as a succeeded operation and replays it idempotently', async () => {
  const f = await fixture();
  const group = await f.create();
  f.add(group.upstreamId);
  await f.service.sync(f.actor, group.groupId);
  const member = (await f.store.materials(f.actor.userId, group.groupId, 20))[0]!;
  const requestId = randomUUID();
  const switchLine = () =>
    f.transport.mockImplementationOnce(async () =>
      Response.json({ asset_supplier_id: '44', only_suppliers: {} }),
    );

  switchLine();
  await expect(
    f.service.remove(f.actor, 'group', group.groupId, requestId, group.revision, 'upstream', false),
  ).rejects.toMatchObject({ code: 'RESOURCE_IN_USE' });
  expect(await f.service.group(f.actor, group.groupId)).toMatchObject({ state: 'ready' });
  expect(
    (
      await f.pool.query(
        `SELECT m.state,gb.state AS group_binding_state,ab.state AS asset_binding_state
           FROM mio_materials m
           JOIN mio_material_asset_bindings ab ON ab.material_id=m.id
           JOIN mio_material_group_bindings gb ON gb.id=ab.group_binding_id
          WHERE m.id=$1`,
        [member.id],
      )
    ).rows[0],
  ).toEqual({ state: 'active', group_binding_state: 'ready', asset_binding_state: 'active' });
  const response = await f.service.remove(
    f.actor,
    'group',
    group.groupId,
    requestId,
    group.revision,
    'upstream',
    true,
  );
  expect(response).toMatchObject({
    operation: {
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      kind: 'delete_group_upstream',
      state: 'succeeded',
      resultLocalId: group.groupId,
    },
  });
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=DeleteAssetGroup')),
  ).toHaveLength(0);
  expect(
    (
      await f.pool.query(
        `SELECT g.state AS group_state,m.state AS material_state,gb.state AS group_binding_state,
                ab.state AS asset_binding_state,o.state AS operation_state,o.protocol_snapshot
           FROM mio_material_groups g
           JOIN mio_materials m ON m.group_id=g.id
           JOIN mio_material_group_bindings gb ON gb.group_id=g.id
           JOIN mio_material_asset_bindings ab ON ab.material_id=m.id
           JOIN mio_material_operations o ON o.request_id=$2
          WHERE g.id=$1`,
        [group.groupId, requestId],
      )
    ).rows[0],
  ).toMatchObject({
    group_state: 'deleted',
    material_state: 'deleted',
    group_binding_state: 'deleted',
    asset_binding_state: 'deleted',
    operation_state: 'succeeded',
    protocol_snapshot: { version: 1, supplierId: '44', confirmCascade: true },
  });
  expect(
    await f.service.remove(
      f.actor,
      'group',
      group.groupId,
      requestId,
      group.revision,
      'upstream',
      true,
    ),
  ).toEqual(response);
});

it('settles cross-line material deletion locally and converts a post-admission 401 into success', async () => {
  const f = await fixture();
  const group = await f.create();
  f.add(group.upstreamId);
  await f.service.sync(f.actor, group.groupId);
  const material = (await f.store.materials(f.actor.userId, group.groupId, 20))[0]!;
  const requestId = randomUUID();
  f.transport.mockImplementationOnce(async () =>
    Response.json({ asset_supplier_id: '44', only_suppliers: {} }),
  );
  const local = await f.service.remove(
    f.actor,
    'material',
    material.id,
    requestId,
    material.revision,
    'upstream',
  );
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=CreateAsset&')),
  ).toHaveLength(0);
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=DeleteAsset&')),
  ).toHaveLength(0);
  expect(local).toMatchObject({
    operation: {
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      kind: 'delete_material_upstream',
      state: 'succeeded',
      resultLocalId: material.id,
    },
  });
  expect(
    (
      await f.pool.query(
        `SELECT m.state,ab.state AS binding_state,o.state AS operation_state
           FROM mio_materials m
           JOIN mio_material_asset_bindings ab ON ab.material_id=m.id
           JOIN mio_material_operations o ON o.request_id=$2
          WHERE m.id=$1`,
        [material.id, requestId],
      )
    ).rows[0],
  ).toEqual({ state: 'deleted', binding_state: 'deleted', operation_state: 'succeeded' });
  expect(
    await f.service.remove(
      f.actor,
      'material',
      material.id,
      requestId,
      material.revision,
      'upstream',
    ),
  ).toEqual(local);

  const secondGroup = await f.create('401 fallback');
  f.add(secondGroup.upstreamId, 2);
  await f.service.sync(f.actor, secondGroup.groupId);
  const secondMaterial = (await f.store.materials(f.actor.userId, secondGroup.groupId, 20))[0]!;
  const secondRequest = randomUUID();
  f.override(async (action) =>
    action === 'DeleteAsset' ? envelope(action, {}, 401, 'Unauthorized') : undefined,
  );
  const remoteFallback = await f.service.remove(
    f.actor,
    'material',
    secondMaterial.id,
    secondRequest,
    secondMaterial.revision,
    'upstream',
  );
  expect(remoteFallback).toMatchObject({
    operation: {
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      kind: 'delete_material_upstream',
      state: 'succeeded',
      resultLocalId: secondMaterial.id,
    },
  });
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=DeleteAsset&')),
  ).toHaveLength(1);
  expect(
    (await f.pool.query('SELECT state FROM mio_materials WHERE id=$1', [secondMaterial.id]))
      .rows[0],
  ).toEqual({ state: 'deleted' });

  const thirdGroup = await f.create('supplier not pinned fallback');
  f.add(thirdGroup.upstreamId, 3);
  await f.service.sync(f.actor, thirdGroup.groupId);
  const thirdMaterial = (await f.store.materials(f.actor.userId, thirdGroup.groupId, 20))[0]!;
  const thirdRequest = randomUUID();
  f.override(undefined);
  f.transport.mockImplementationOnce(async () =>
    Response.json({ asset_supplier_id: null, only_suppliers: {} }),
  );
  const unpinnedFallback = await f.service.remove(
    f.actor,
    'material',
    thirdMaterial.id,
    thirdRequest,
    thirdMaterial.revision,
    'upstream',
  );
  expect(unpinnedFallback).toMatchObject({
    operation: {
      kind: 'delete_material_upstream',
      state: 'succeeded',
      resultLocalId: thirdMaterial.id,
    },
  });
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=DeleteAsset&')),
  ).toHaveLength(1);

  const fourthGroup = await f.create('supplier lookup 401 fallback');
  f.add(fourthGroup.upstreamId, 4);
  await f.service.sync(f.actor, fourthGroup.groupId);
  const fourthMaterial = (await f.store.materials(f.actor.userId, fourthGroup.groupId, 20))[0]!;
  const fourthRequest = randomUUID();
  const deleteCallsBeforeLookupFailure = f.transport.mock.calls.filter(([url]) =>
    String(url).includes('Action=DeleteAsset&'),
  ).length;
  f.transport.mockImplementationOnce(async () => new Response('{}', { status: 401 }));
  const lookupFallback = await f.service.remove(
    f.actor,
    'material',
    fourthMaterial.id,
    fourthRequest,
    fourthMaterial.revision,
    'upstream',
  );
  expect(lookupFallback).toMatchObject({
    operation: {
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      kind: 'delete_material_upstream',
      state: 'succeeded',
      resultLocalId: fourthMaterial.id,
    },
  });
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=DeleteAsset&')),
  ).toHaveLength(deleteCallsBeforeLookupFailure);
  expect(
    (
      await f.pool.query(
        `SELECT m.state,ab.state AS binding_state,o.state AS operation_state
           FROM mio_materials m
           JOIN mio_material_asset_bindings ab ON ab.material_id=m.id
           JOIN mio_material_operations o ON o.request_id=$2
          WHERE m.id=$1`,
        [fourthMaterial.id, fourthRequest],
      )
    ).rows[0],
  ).toEqual({ state: 'deleted', binding_state: 'deleted', operation_state: 'succeeded' });
});

it('deletes a material after its group revision changes independently', async () => {
  const f = await fixture();
  const group = await f.create('revision mismatch');
  f.add(group.upstreamId);
  await f.service.sync(f.actor, group.groupId);
  const material = (await f.store.materials(f.actor.userId, group.groupId, 20))[0]!;
  const renamed = await f.service.rename(f.actor, group.groupId, group.revision, 'Renamed group');
  expect(renamed.revision).toBeGreaterThan(material.revision);
  const requestId = randomUUID();
  f.transport.mockImplementationOnce(async () =>
    Response.json({ asset_supplier_id: '44', only_suppliers: {} }),
  );
  const result = await f.service.remove(
    f.actor,
    'material',
    material.id,
    requestId,
    material.revision,
    'upstream',
  );
  expect(result).toMatchObject({
    operation: {
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      kind: 'delete_material_upstream',
      state: 'succeeded',
      resultLocalId: material.id,
    },
  });
  expect(
    (
      await f.pool.query(
        `SELECT m.state,ab.state AS binding_state,o.state AS operation_state
           FROM mio_materials m
           JOIN mio_material_asset_bindings ab ON ab.material_id=m.id
           JOIN mio_material_operations o ON o.request_id=$2
          WHERE m.id=$1`,
        [material.id, requestId],
      )
    ).rows[0],
  ).toEqual({ state: 'deleted', binding_state: 'deleted', operation_state: 'succeeded' });
});

it('settles a post-admission 401 when the delete lease expires before local fallback', async () => {
  const f = await fixture();
  const group = await f.create('expired delete lease');
  f.add(group.upstreamId);
  await f.service.sync(f.actor, group.groupId);
  const material = (await f.store.materials(f.actor.userId, group.groupId, 20))[0]!;
  const requestId = randomUUID();
  f.override(async (action) => {
    if (action !== 'DeleteAsset') return;
    await f.pool.query(
      "UPDATE mio_material_operations SET lease_until=clock_timestamp()-interval '1 second' WHERE request_id=$1",
      [requestId],
    );
    return envelope(action, {}, 401, 'Unauthorized');
  });
  const result = await f.service.remove(
    f.actor,
    'material',
    material.id,
    requestId,
    material.revision,
    'upstream',
  );
  expect(result).toMatchObject({
    operation: {
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      kind: 'delete_material_upstream',
      state: 'unknown',
      errorCode: 'MATERIAL_OPERATION_SUPERSEDED',
    },
  });
  expect(
    (
      await f.pool.query(
        `SELECT m.state,ab.state AS binding_state,o.state AS operation_state
           FROM mio_materials m
           JOIN mio_material_asset_bindings ab ON ab.material_id=m.id
           JOIN mio_material_operations o ON o.request_id=$2
          WHERE m.id=$1`,
        [material.id, requestId],
      )
    ).rows[0],
  ).toEqual({ state: 'unknown', binding_state: 'active', operation_state: 'unknown' });
  expect(
    (
      await f.pool.query("SELECT state FROM mio_materials WHERE id=$1 AND state='deleting'", [
        material.id,
      ])
    ).rowCount,
  ).toBe(0);
});

it('allows a settled unknown material to fall back to local deletion', async () => {
  const f = await fixture();
  const group = await f.create('settled unknown material');
  f.add(group.upstreamId);
  await f.service.sync(f.actor, group.groupId);
  const material = (await f.store.materials(f.actor.userId, group.groupId, 20))[0]!;
  await f.pool.query(
    "UPDATE mio_materials SET state='unknown',error_code='UPSTREAM_RESULT_UNKNOWN' WHERE id=$1",
    [material.id],
  );
  const requestId = randomUUID();
  f.transport.mockImplementationOnce(async () =>
    Response.json({ asset_supplier_id: '44', only_suppliers: {} }),
  );
  const result = await f.service.remove(
    f.actor,
    'material',
    material.id,
    requestId,
    material.revision,
    'upstream',
  );
  expect(result).toMatchObject({
    operation: {
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      kind: 'delete_material_upstream',
      state: 'succeeded',
      resultLocalId: material.id,
    },
  });
  expect(
    (
      await f.pool.query(
        `SELECT m.state,ab.state AS binding_state,o.state AS operation_state
           FROM mio_materials m
           JOIN mio_material_asset_bindings ab ON ab.material_id=m.id
           JOIN mio_material_operations o ON o.request_id=$2
          WHERE m.id=$1`,
        [material.id, requestId],
      )
    ).rows[0],
  ).toEqual({ state: 'deleted', binding_state: 'deleted', operation_state: 'succeeded' });
});

it('preserves local material state and the 403 operation error', async () => {
  const f = await fixture();
  const group = await f.create('forbidden material delete');
  f.add(group.upstreamId);
  await f.service.sync(f.actor, group.groupId);
  const material = (await f.store.materials(f.actor.userId, group.groupId, 20))[0]!;
  const requestId = randomUUID();
  f.override(async (action) =>
    action === 'DeleteAsset' ? envelope(action, {}, 403, 'Forbidden') : undefined,
  );
  const result = await f.service.remove(
    f.actor,
    'material',
    material.id,
    requestId,
    material.revision,
    'upstream',
  );
  expect(result).toMatchObject({
    operation: {
      operationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      kind: 'delete_material_upstream',
      state: 'failed',
      errorCode: 'PROVIDER_RESOURCE_FORBIDDEN',
    },
  });
  expect(
    (
      await f.pool.query(
        `SELECT m.state,ab.state AS binding_state,o.state AS operation_state
           FROM mio_materials m
           JOIN mio_material_asset_bindings ab ON ab.material_id=m.id
           JOIN mio_material_operations o ON o.request_id=$2
          WHERE m.id=$1`,
        [material.id, requestId],
      )
    ).rows[0],
  ).toEqual({ state: 'active', binding_state: 'active', operation_state: 'failed' });
});

it.each([
  [
    'supplier not pinned',
    async (f: MaterialFixture, materialId: string) =>
      f.service.prepareVideoMaterials(
        f.actor.userId,
        'doubao-seedance-2-0-fast',
        [{ materialId }],
        {
          supplierId: null,
          deadlineAt: new Date(Date.now() + 60_000).toISOString(),
          healedMaterialIds: [],
        },
        'synthetic-material-private-key',
        vi.fn(async () => 'https://cos.fixture/material'),
        new AbortController().signal,
      ),
    'MATERIAL_SUPPLIER_NOT_PINNED',
    '当前账户未配置只用的素材供应商，请配置线路或关闭全局路由策略',
  ],
  [
    'remote-only handoff',
    async (f: MaterialFixture, materialId: string) =>
      f.service.prepareVideoMaterials(
        f.actor.userId,
        'doubao-seedance-2-0-fast',
        [{ materialId }],
        {
          supplierId: '33',
          deadlineAt: new Date(Date.now() + 60_000).toISOString(),
          healedMaterialIds: [],
        },
        'synthetic-material-private-key',
        vi.fn(async () => 'https://cos.fixture/material'),
        new AbortController().signal,
      ),
    'MATERIAL_REMOTE_ONLY_CANNOT_HANDOFF',
    '该认证素材缺少本地原件，无法自动跨线路同步，请重新上传原文件',
  ],
] as const)('returns a clear public message for %s', async (_name, invoke, code, message) => {
  const f = await fixture();
  const group = await f.create();
  f.add(group.upstreamId);
  await f.service.sync(f.actor, group.groupId);
  const material = (await f.store.materials(f.actor.userId, group.groupId, 20))[0]!;
  await expect(invoke(f, material.id)).rejects.toMatchObject({ code, publicMessage: message });
});

it('coalesces concurrent cross-line preparation into one group and one asset upload', async () => {
  const f = await fixture();
  const group = await f.create();
  const materialId = await addLocalMaterial(f, group.groupId);
  const groupStarted = Promise.withResolvers<void>();
  const releaseGroup = Promise.withResolvers<void>();
  f.override(async (action) => {
    if (action === 'CreateAssetGroup') {
      groupStarted.resolve();
      await releaseGroup.promise;
    }
    return undefined;
  });
  const prep: VideoMaterialPreparation = {
    supplierId: '44',
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    healedMaterialIds: [],
  };
  const initialGroupCreates = f.transport.mock.calls.filter(([url]) =>
    String(url).includes('Action=CreateAssetGroup'),
  ).length;
  const prepare = (current = prep) =>
    f.service.prepareVideoMaterials(
      f.actor.userId,
      'doubao-seedance-2-0-fast',
      [{ materialId }],
      current,
      'synthetic-material-private-key',
      vi.fn(async () => 'https://cos.fixture/material'),
      new AbortController().signal,
    );
  const prepareUntilReady = async () => {
    let current = prep;
    for (let attempt = 0; attempt < 20; attempt++) {
      const result = await prepare(current);
      if (result.ready) return result;
      current = result.prep;
      const row = (
        await f.pool.query<{ upstream_asset_id: string }>(
          `SELECT state,upstream_asset_id FROM mio_material_asset_bindings
           WHERE material_id=$1 AND supplier_id='44' AND state IN ('certifying','processing')`,
          [materialId],
        )
      ).rows[0];
      if (row?.upstream_asset_id) {
        f.items.get(row.upstream_asset_id)!.Status = 'Active';
        await f.pool.query(
          "UPDATE mio_material_asset_bindings SET next_query_at=NULL WHERE material_id=$1 AND supplier_id='44'",
          [materialId],
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('cross-line preparation did not become ready');
  };
  const first = prepareUntilReady();
  await groupStarted.promise;
  const second = prepareUntilReady();
  await new Promise((resolve) => setTimeout(resolve, 30));
  releaseGroup.resolve();
  const [a, b] = await Promise.all([first, second]);
  expect(a.ready).toBe(true);
  expect(b.ready).toBe(true);
  const actions = f.transport.mock.calls.map(([url]) =>
    new URL(String(url)).searchParams.get('Action'),
  );
  expect(actions.filter((action) => action === 'CreateAssetGroup')).toHaveLength(
    initialGroupCreates + 1,
  );
  expect(actions.filter((action) => action === 'CreateAsset')).toHaveLength(1);
});

it('throttles processing preparation polls for three seconds', async () => {
  const f = await fixture();
  const group = await f.create();
  const materialId = await addLocalMaterial(f, group.groupId);
  const prep: VideoMaterialPreparation = {
    supplierId: '44',
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    healedMaterialIds: [],
  };
  const prepare = () =>
    f.service.prepareVideoMaterials(
      f.actor.userId,
      'doubao-seedance-2-0-fast',
      [{ materialId }],
      prep,
      'synthetic-material-private-key',
      vi.fn(async () => 'https://cos.fixture/material'),
      new AbortController().signal,
    );
  await expect(prepare()).resolves.toMatchObject({ ready: false });
  const before = (
    await f.pool.query<{ next_query_at: Date; upstream_asset_id: string }>(
      `SELECT next_query_at,upstream_asset_id FROM mio_material_asset_bindings
       WHERE material_id=$1 AND supplier_id='44' AND state='processing'`,
      [materialId],
    )
  ).rows[0]!;
  expect(before.next_query_at.getTime()).toBeGreaterThan(Date.now() + 2_000);
  const calls = f.transport.mock.calls.length;
  await expect(prepare()).resolves.toMatchObject({ ready: false });
  expect(f.transport).toHaveBeenCalledTimes(calls);
  const after = (
    await f.pool.query<{ next_query_at: Date }>(
      `SELECT next_query_at FROM mio_material_asset_bindings
       WHERE material_id=$1 AND supplier_id='44' AND state='processing'`,
      [materialId],
    )
  ).rows[0]!;
  expect(after.next_query_at.getTime()).toBe(before.next_query_at.getTime());
});

it('rebuilds one missing remote asset once and fails quickly on its second 404', async () => {
  const f = await fixture();
  const group = await f.create();
  const materialId = await addLocalMaterial(f, group.groupId);
  const prep: VideoMaterialPreparation = {
    supplierId: '44',
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    healedMaterialIds: [],
  };
  const materialUrl = vi.fn(async () => 'https://cos.fixture/material');
  const prepare = (
    current: VideoMaterialPreparation,
    persistPrep?: (next: VideoMaterialPreparation) => Promise<boolean>,
  ) =>
    f.service.prepareVideoMaterials(
      f.actor.userId,
      'doubao-seedance-2-0-fast',
      [{ materialId }],
      current,
      'synthetic-material-private-key',
      materialUrl,
      new AbortController().signal,
      persistPrep,
    );
  await expect(prepare(prep)).resolves.toMatchObject({ ready: false });
  const original = (
    await f.pool.query<{ id: string; upstream_asset_id: string }>(
      `SELECT id,upstream_asset_id FROM mio_material_asset_bindings
       WHERE material_id=$1 AND supplier_id='44' AND state='processing'`,
      [materialId],
    )
  ).rows[0]!;
  f.items.delete(original.upstream_asset_id);
  await f.pool.query(
    `UPDATE mio_material_asset_bindings SET next_query_at=clock_timestamp()-interval '1 second'
     WHERE id=$1`,
    [original.id],
  );
  const persisted: VideoMaterialPreparation[] = [];
  const rebuilt = await prepare(prep, async (next) => {
    persisted.push(next);
    return true;
  });
  expect(rebuilt).toMatchObject({ ready: false, prep: { healedMaterialIds: [materialId] } });
  expect(persisted).toEqual([{ ...prep, healedMaterialIds: [materialId] }]);
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=CreateAsset&')),
  ).toHaveLength(2);
  const replacement = (
    await f.pool.query<{ id: string; upstream_asset_id: string }>(
      `SELECT id,upstream_asset_id FROM mio_material_asset_bindings
       WHERE material_id=$1 AND supplier_id='44' AND state='processing'
       ORDER BY created_at DESC LIMIT 1`,
      [materialId],
    )
  ).rows[0]!;
  f.items.delete(replacement.upstream_asset_id);
  await f.pool.query(
    `UPDATE mio_material_asset_bindings SET next_query_at=clock_timestamp()-interval '1 second'
     WHERE id=$1`,
    [replacement.id],
  );
  await expect(prepare(rebuilt.prep)).rejects.toMatchObject({
    code: 'MATERIAL_PREP_RESOURCE_NOT_FOUND',
  });
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=CreateAsset&')),
  ).toHaveLength(2);
});

it('returns public messages for real-group line mismatch and unknown preparation', async () => {
  const realFixture = await fixture();
  const realGroup = await realFixture.create();
  const realMaterial = await addLocalMaterial(realFixture, realGroup.groupId);
  await realFixture.pool.query(
    "UPDATE mio_material_groups SET group_type='real',auth_status='verified' WHERE id=$1",
    [realGroup.groupId],
  );
  const prep = {
    supplierId: '44',
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    healedMaterialIds: [],
  };
  const call = (f: MaterialFixture, materialId: string) =>
    f.service.prepareVideoMaterials(
      f.actor.userId,
      'doubao-seedance-2-0-fast',
      [{ materialId }],
      prep,
      'synthetic-material-private-key',
      vi.fn(async () => 'https://cos.fixture/material'),
      new AbortController().signal,
    );
  await expect(call(realFixture, realMaterial)).rejects.toMatchObject({
    code: 'MATERIAL_REAL_GROUP_LINE_MISMATCH',
    publicMessage: '真人认证素材组仅支持在原认证线路使用，请切回原线路或在当前线路重新完成真人认证',
  });

  const unknownFixture = await fixture();
  const unknownGroup = await unknownFixture.create();
  const unknownMaterial = await addLocalMaterial(unknownFixture, unknownGroup.groupId);
  await unknownFixture.pool.query(
    `INSERT INTO mio_material_group_bindings(
       id,owner_id,provider_type,group_id,supplier_id,state
     ) VALUES($1,$2,'onelink',$3,'44','unknown')`,
    [randomUUID(), unknownFixture.actor.userId, unknownGroup.groupId],
  );
  await expect(call(unknownFixture, unknownMaterial)).rejects.toMatchObject({
    code: 'MATERIAL_PREP_UNKNOWN',
    publicMessage: '跨线路同步认证素材结果未确认，请稍后刷新状态或重试',
  });
});

it.each([
  ['sync lease', false],
  ['sync lease', true],
  ['unsettled operation', false],
  ['unsettled operation', true],
] as const)(
  'rejects remote group deletion with an active %s (confirmCascade=%s) before credentials or upstream access',
  async (scenario, confirmCascade) => {
    const f = await fixture();
    const group = await f.create();
    if (scenario === 'sync lease') {
      await f.store.claimGroup(f.actor.userId, group.groupId, undefined, '1');
    } else {
      f.add(group.upstreamId);
      await f.service.sync(f.actor, group.groupId);
      const material = (await f.store.materials(f.actor.userId, group.groupId, 20))[0]!;
      await f.store.beginDelete(
        f.actor.userId,
        randomUUID(),
        sha256Utf8(
          JSON.stringify({ id: material.id, revision: material.revision, scope: 'upstream' }),
        ),
        'material',
        material.id,
        material.revision,
        await f.provider.snapshotAccount(f.actor.userId),
        undefined,
        '33',
      );
    }

    const snapshot = vi.spyOn(f.provider, 'snapshotAccount');
    const decrypt = vi.spyOn(f.provider, 'openAccountSnapshot');
    const before = f.transport.mock.calls.length;
    await expect(
      f.service.remove(
        f.actor,
        'group',
        group.groupId,
        randomUUID(),
        group.revision,
        'upstream',
        confirmCascade,
      ),
    ).rejects.toMatchObject({ status: 409, code: 'MATERIAL_BUSY' });
    expect(snapshot).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
    expect(f.transport).toHaveBeenCalledTimes(before);
    expect(await f.service.group(f.actor, group.groupId)).toMatchObject({
      state: 'ready',
      revision: group.revision,
    });
    expect(
      (
        await f.pool.query(
          "SELECT id FROM mio_material_operations WHERE owner_id=$1 AND kind='delete_group_upstream'",
          [f.actor.userId],
        )
      ).rowCount,
    ).toBe(0);
  },
);

it.each([403, 503] as const)(
  'keeps a nonempty local group rejection ahead of a preset upstream %i response',
  async (status) => {
    const f = await fixture();
    const group = await f.create();
    f.add(group.upstreamId);
    await f.service.sync(f.actor, group.groupId);
    f.override(async (action) =>
      action === 'GetAssetGroup'
        ? envelope(action, {}, status, status === 403 ? 'Forbidden' : 'ServiceUnavailable')
        : undefined,
    );

    const snapshot = vi.spyOn(f.provider, 'snapshotAccount');
    const decrypt = vi.spyOn(f.provider, 'openAccountSnapshot');
    const before = f.transport.mock.calls.length;
    await expect(
      f.service.remove(f.actor, 'group', group.groupId, randomUUID(), group.revision, 'upstream'),
    ).rejects.toMatchObject({ status: 409, code: 'RESOURCE_IN_USE' });
    expect(snapshot).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
    expect(f.transport).toHaveBeenCalledTimes(before);
    expect(await f.service.group(f.actor, group.groupId)).toMatchObject({
      state: 'ready',
      revision: group.revision,
    });
    expect(
      f.transport.mock.calls.filter(([url]) => String(url).includes('Action=DeleteAssetGroup')),
    ).toHaveLength(0);
  },
);

it.each(['sync lease', 'nonempty material', 'group revision'] as const)(
  'rechecks %s changes after the remote group 404 before deleting locally',
  async (scenario) => {
    const f = await fixture();
    const group = await f.create();
    f.override(async (action) => {
      if (action !== 'GetAssetGroup') return;
      if (scenario === 'sync lease')
        await f.pool.query(
          "UPDATE mio_material_groups SET sync_lease_id=$2,sync_lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1",
          [group.groupId, randomUUID()],
        );
      else if (scenario === 'nonempty material')
        await f.pool.query(
          `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,asset_type,name,state,registration_credential_version)
           VALUES($1,$2,'onelink',$3,'image','Concurrent','active',1)`,
          [randomUUID(), f.actor.userId, group.groupId],
        );
      else
        await f.pool.query('UPDATE mio_material_groups SET revision=revision+1 WHERE id=$1', [
          group.groupId,
        ]);
      return envelope(action, {}, 404, 'ResourceNotFound');
    });

    await expect(
      f.service.remove(f.actor, 'group', group.groupId, randomUUID(), group.revision, 'upstream'),
    ).rejects.toMatchObject(
      scenario === 'group revision'
        ? { status: 409, code: 'REVISION_CONFLICT' }
        : {
            status: 409,
            code: scenario === 'sync lease' ? 'MATERIAL_BUSY' : 'RESOURCE_IN_USE',
          },
    );
    expect(
      f.transport.mock.calls.filter(([url]) => String(url).includes('Action=GetAssetGroup')),
    ).toHaveLength(1);
    expect(
      f.transport.mock.calls.filter(([url]) => String(url).includes('Action=DeleteAssetGroup')),
    ).toHaveLength(0);
    expect(
      (await f.pool.query('SELECT state FROM mio_material_groups WHERE id=$1', [group.groupId]))
        .rows[0].state,
    ).toBe('ready');
    expect(
      (
        await f.pool.query(
          "SELECT id FROM mio_material_operations WHERE owner_id=$1 AND kind='delete_group_upstream'",
          [f.actor.userId],
        )
      ).rowCount,
    ).toBe(0);
  },
);

it.each(['local tombstone', 'unsynchronized material', 'external insertion'] as const)(
  'rejects remote group deletion with %s before creating a deletion operation',
  async (scenario) => {
    const f = await fixture();
    const group = await f.create();
    let upstream: string;
    if (scenario === 'local tombstone') {
      upstream = f.add(group.upstreamId);
      await f.service.sync(f.actor, group.groupId);
      const row = (await f.store.materials(f.actor.userId, group.groupId, 20))[0]!;
      await f.service.remove(f.actor, 'material', row.id, randomUUID(), row.revision, 'local');
    } else if (scenario === 'unsynchronized material') {
      upstream = f.add(group.upstreamId);
    } else {
      upstream = '';
      f.override(async (action) => {
        if (action === 'GetAssetGroup') upstream = f.add(group.upstreamId);
        return;
      });
    }
    const requestId = randomUUID();
    for (let attempt = 0; attempt < 2; attempt++)
      await expect(
        f.service.remove(f.actor, 'group', group.groupId, requestId, group.revision, 'upstream'),
      ).rejects.toMatchObject({ status: 409, code: 'RESOURCE_IN_USE' });
    expect(f.items.has(upstream)).toBe(true);
    expect(f.groups.has(group.upstreamId)).toBe(true);
    expect(await f.service.group(f.actor, group.groupId)).toMatchObject({
      state: 'ready',
      revision: group.revision,
    });
    expect(
      f.transport.mock.calls.filter(([url]) => String(url).includes('Action=DeleteAssetGroup')),
    ).toHaveLength(0);
    expect(
      (
        await f.pool.query(
          "SELECT id FROM mio_material_operations WHERE kind='delete_group_upstream'",
        )
      ).rowCount,
    ).toBe(0);
  },
);

it.each([
  [400, '素材组名称不合规', 'failed', '素材组名称不合规'],
  [400, 'Bearer secret', 'failed', null],
  [400, '请检查 group-20260926000000-abcde', 'failed', null],
  [503, '请稍后重试', 'unknown', null],
] as const)(
  'returns only a confirmed public group failure on read and replay %#',
  async (status, message, state, errorMessage) => {
    const f = await fixture();
    f.override(async () => Response.json({ error: { message } }, { status }));
    const id = randomUUID();
    const { operation } = await f.service.createGroup(f.actor, id, 'group');
    expect(operation).toMatchObject({ state, errorMessage });
    expect((await f.service.createGroup(f.actor, id, 'group')).operation).toEqual(operation);
    expect(await f.service.operation(f.actor, operation.operationId)).toMatchObject({
      state,
      errorMessage,
    });
    expect(f.transport).toHaveBeenCalledOnce();
  },
);

it('replays a rejected group deletion with the original public reason and no second delete', async () => {
  const f = await fixture();
  const group = await f.create();
  const requestId = randomUUID();
  f.override(async (action) =>
    action === 'DeleteAssetGroup'
      ? Response.json({ error: { message: '请先解除素材组关联' } }, { status: 400 })
      : undefined,
  );
  const remove = () =>
    f.service.remove(f.actor, 'group', group.groupId, requestId, group.revision, 'upstream', true);
  const response = await remove();
  expect(response).toMatchObject({
    operation: { state: 'failed', errorMessage: '请先解除素材组关联' },
  });
  expect(await remove()).toEqual(response);
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=DeleteAssetGroup')),
  ).toHaveLength(1);
});

it('projects a rejected deletion onto the material until the next observation', async () => {
  const f = await fixture();
  const group = await f.create();
  f.add(group.upstreamId);
  await f.service.sync(f.actor, group.groupId);
  const [row] = await f.store.materials(f.actor.userId, group.groupId, 20);
  f.override(async (action) =>
    action === 'DeleteAsset'
      ? Response.json({ error: { message: '请先解除关联' } }, { status: 400 })
      : undefined,
  );
  expect(
    await f.service.remove(f.actor, 'material', row!.id, randomUUID(), row!.revision, 'upstream'),
  ).toMatchObject({ operation: { state: 'failed', errorMessage: '请先解除关联' } });
  expect(await f.service.material(f.actor, row!.id)).toMatchObject({
    state: 'active',
    errorMessage: '请先解除关联',
  });
  await f.service.sync(f.actor, group.groupId);
  expect(await f.service.material(f.actor, row!.id)).toMatchObject({
    state: 'active',
    errorMessage: null,
  });
});

it('resolves video material identity locally without supplier verification during admission', async () => {
  const f = await fixture();
  const group = await f.create();
  f.add(group.upstreamId);
  await f.service.sync(f.actor, group.groupId);
  const [row] = await f.store.materials(f.actor.userId, group.groupId, 20);
  const snapshot = await f.provider.snapshotAccount(f.actor.userId);
  const verify = () =>
    f.service.resolveVideoMaterials(f.actor, [row!.id], snapshot, new AbortController().signal);
  const calls = f.transport.mock.calls.length;
  await expect(verify()).resolves.toEqual([
    {
      materialId: row!.id,
      assetType: 'image',
      groupId: group.groupId,
      sourceAssetId: null,
    },
  ]);
  expect(f.transport).toHaveBeenCalledTimes(calls);
});

it('persists unknown remote deletion and recovers by exact resource query without repeating delete', async () => {
  const f = await fixture();
  const group = await f.create();
  const upstream = f.add(group.upstreamId);
  await f.service.sync(f.actor, group.groupId);
  const row = (await f.store.materials(f.actor.userId, group.groupId, 20))[0]!;
  const request = randomUUID();
  f.override(async (action) => {
    if (action === 'DeleteAsset') {
      f.items.delete(upstream);
      throw new Error('RESPONSE_LOST');
    }
    return;
  });
  const deleting = await f.service.remove(
    f.actor,
    'material',
    row.id,
    request,
    row.revision,
    'upstream',
  );
  expect(deleting).toMatchObject({ operation: { state: 'unknown', errorMessage: null } });
  if (!('operation' in deleting)) throw new Error();
  f.override(undefined);
  const pending = await f.store.ownedMaterial(f.actor.userId, row.id);
  f.add(group.upstreamId); // A stale list observation cannot supersede the unknown removal.
  await f.service.sync(f.actor, group.groupId);
  expect(await f.store.ownedMaterial(f.actor.userId, row.id)).toEqual(pending);
  f.items.delete(upstream);
  const recovered = await f.service.operation(f.actor, deleting.operation.operationId);
  expect(recovered.state).toBe('succeeded');
  expect(
    (await f.pool.query('SELECT state FROM mio_materials WHERE id=$1', [row.id])).rows[0].state,
  ).toBe('deleted');
  expect(
    await f.service.remove(f.actor, 'material', row.id, request, row.revision, 'upstream'),
  ).toMatchObject({ operation: { state: 'succeeded' } });
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=DeleteAsset&')),
  ).toHaveLength(1);
});

it('keeps historical unknown group deletion idempotent and holds recovery to one lease and cooldown', async () => {
  const f = await fixture();
  const group = await f.create();
  const requestId = randomUUID();
  const { operation } = await f.store.beginDelete(
    f.actor.userId,
    requestId,
    sha256Utf8(JSON.stringify({ id: group.groupId, revision: group.revision, scope: 'upstream' })),
    'group',
    group.groupId,
    group.revision,
    await f.provider.snapshotAccount(f.actor.userId),
    undefined,
    '33',
  );
  await f.store.failOperation(f.actor.userId, operation, true, 'UPSTREAM_RESULT_UNKNOWN', null);
  const beforeReplay = f.transport.mock.calls.length;
  const deleting = await f.service.remove(
    f.actor,
    'group',
    group.groupId,
    requestId,
    group.revision,
    'upstream',
  );
  if (!('operation' in deleting)) throw new Error();
  expect(deleting.operation).toMatchObject({ operationId: operation.id, state: 'unknown' });
  await expect(
    f.service.remove(f.actor, 'group', group.groupId, requestId, group.revision, 'upstream', true),
  ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  expect(
    await f.service.remove(
      f.actor,
      'group',
      group.groupId,
      requestId,
      group.revision,
      'upstream',
      false,
    ),
  ).toEqual(deleting);
  expect(f.transport).toHaveBeenCalledTimes(beforeReplay);
  f.override(async (action) =>
    action === 'GetAssetGroup' ? envelope(action, {}, 403, 'Forbidden') : undefined,
  );
  expect(await f.service.operation(f.actor, deleting.operation.operationId)).toMatchObject({
    state: 'unknown',
    errorCode: 'PROVIDER_RESOURCE_FORBIDDEN',
  });
  const before = f.transport.mock.calls.length;
  await Promise.all(
    Array.from({ length: 5 }, () => f.service.operation(f.actor, deleting.operation.operationId)),
  );
  expect(f.transport).toHaveBeenCalledTimes(before);
  expect(
    (await f.pool.query('SELECT state FROM mio_material_groups WHERE id=$1', [group.groupId]))
      .rows[0].state,
  ).toBe('unknown');
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=DeleteAssetGroup')),
  ).toHaveLength(0);
});

it('recovers a historical unknown group deletion by original identity on exact 404', async () => {
  const f = await fixture();
  const group = await f.create();
  const requestId = randomUUID();
  const { operation } = await f.store.beginDelete(
    f.actor.userId,
    requestId,
    sha256Utf8(JSON.stringify({ id: group.groupId, revision: group.revision, scope: 'upstream' })),
    'group',
    group.groupId,
    group.revision,
    await f.provider.snapshotAccount(f.actor.userId),
    undefined,
    '33',
  );
  await f.store.failOperation(f.actor.userId, operation, true, 'UPSTREAM_RESULT_UNKNOWN', null);
  f.override(async (action) =>
    action === 'GetAssetGroup' ? envelope(action, {}, 404, 'ResourceNotFound') : undefined,
  );

  expect(await f.service.operation(f.actor, operation.id)).toMatchObject({
    operationId: operation.id,
    state: 'succeeded',
    resultLocalId: group.groupId,
  });
  const gets = f.transport.mock.calls.filter(([url]) =>
    String(url).includes('Action=GetAssetGroup'),
  );
  expect(gets).toHaveLength(1);
  expect(JSON.parse(String(gets[0]![1]?.body))).toMatchObject({ Id: group.upstreamId });
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=DeleteAssetGroup')),
  ).toHaveLength(0);
  expect(
    (
      await f.pool.query(
        'SELECT id,request_id,kind,state,result_local_id,protocol_snapshot FROM mio_material_operations WHERE id=$1',
        [operation.id],
      )
    ).rows[0],
  ).toMatchObject({
    id: operation.id,
    request_id: requestId,
    kind: 'delete_group_upstream',
    state: 'succeeded',
    result_local_id: group.groupId,
    protocol_snapshot: { version: 1, upstreamId: group.upstreamId },
  });
  expect(
    (await f.pool.query('SELECT state FROM mio_material_groups WHERE id=$1', [group.groupId]))
      .rows[0].state,
  ).toBe('deleted');
});

it('preserves deterministic pre-send credential failure without local fallback or upstream call', async () => {
  const f = await fixture();
  const group = await f.create();
  f.add(group.upstreamId);
  await f.service.sync(f.actor, group.groupId);
  const row = (await f.store.materials(f.actor.userId, group.groupId, 20))[0]!;
  const { ProviderError } = await import('../../src/providers/contracts.ts');
  const decrypt = vi.spyOn(f.provider, 'openAccountSnapshot').mockImplementation(() => {
    throw new ProviderError(503, 'PROVIDER_CREDENTIAL_INVALID');
  });
  const calls = f.transport.mock.calls.length;
  await expect(
    f.service.createGroup(f.actor, randomUUID(), 'Cannot decrypt'),
  ).rejects.toMatchObject({
    code: 'PROVIDER_CREDENTIAL_INVALID',
  });
  await expect(
    f.service.remove(f.actor, 'material', row.id, randomUUID(), row.revision, 'upstream'),
  ).rejects.toMatchObject({ code: 'PROVIDER_CREDENTIAL_INVALID' });
  expect(f.transport).toHaveBeenCalledTimes(calls);
  expect(await f.service.material(f.actor, row.id)).toHaveProperty('state', 'active');
  decrypt.mockRestore();
  const current = await f.store.ownedMaterial(f.actor.userId, row.id);
  expect(
    await f.service.remove(f.actor, 'material', row.id, randomUUID(), current.revision, 'upstream'),
  ).toMatchObject({ operation: { state: 'succeeded' } });
});

it('treats a verified exact absent resource as already deleted without a second remote mutation', async () => {
  const f = await fixture();
  const group = await f.create();
  f.groups.delete(group.upstreamId);
  const result = await f.service.remove(
    f.actor,
    'group',
    group.groupId,
    randomUUID(),
    group.revision,
    'upstream',
  );
  expect(result).toMatchObject({ operation: { state: 'succeeded' } });
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=DeleteAssetGroup')),
  ).toHaveLength(0);
});

it('rejects a forbidden group delete preflight before any deletion state and allows later management', async () => {
  const f = await fixture();
  const group = await f.create();
  f.override(async (action) =>
    action === 'GetAssetGroup' ? envelope(action, {}, 403, 'Forbidden') : undefined,
  );
  await expect(
    f.service.remove(f.actor, 'group', group.groupId, randomUUID(), group.revision, 'upstream'),
  ).rejects.toMatchObject({ status: 403, code: 'PROVIDER_RESOURCE_FORBIDDEN' });
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=DeleteAssetGroup')),
  ).toHaveLength(0);
  const kept = await f.service.group(f.actor, group.groupId);
  expect(kept.state).toBe('ready');
  f.override(undefined);
  expect(
    await f.service.rename(f.actor, group.groupId, kept.revision, 'Access restored'),
  ).toMatchObject({ state: 'ready', name: 'Access restored' });
});

it('rolls back the entire sync if a lease expires during entity writes, including its summary', async () => {
  const f = await fixture();
  const group = await f.create();
  const { group: claim, lease } = await f.store.claimGroup(
    f.actor.userId,
    group.groupId,
    undefined,
    '1',
  );
  await f.pool.query(
    'CREATE FUNCTION delay_material_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.1); RETURN NEW; END $$',
  );
  await f.pool.query(
    'CREATE TRIGGER delay_material BEFORE INSERT ON mio_materials FOR EACH ROW EXECUTE FUNCTION delay_material_insert()',
  );
  await f.pool.query(
    "UPDATE mio_material_groups SET sync_lease_until=clock_timestamp()+interval '50 milliseconds' WHERE id=$1",
    [group.groupId],
  );
  await expect(
    f.store.applySync(
      f.actor.userId,
      claim,
      lease,
      [
        {
          id: 'asset-20261120000000-abcde',
          groupId: group.upstreamId,
          name: 'Late',
          status: 'Active',
          assetType: 'image',
        },
      ],
      null,
      1,
      '33',
    ),
  ).rejects.toMatchObject({ code: 'MATERIAL_OPERATION_SUPERSEDED' });
  expect(
    (await f.pool.query('SELECT count(*) FROM mio_materials WHERE group_id=$1', [group.groupId]))
      .rows[0].count,
  ).toBe('0');
  expect((await f.store.ownedGroup(f.actor.userId, group.groupId)).last_sync_status).toBe(
    'running',
  );
});

it('retains a confirmed create identity after PG failure and recovers across restart using one exact Get without a second Create', async () => {
  const f = await fixture();
  const request = randomUUID();
  vi.spyOn(f.store, 'finishCreate').mockRejectedValueOnce(new Error('PG_COMMIT_LOST'));
  const result = await f.service.createGroup(f.actor, request, 'Known after response');
  expect(result.operation.state).toBe('unknown');
  const op = await f.store.operation(f.actor.userId, result.operation.operationId);
  expect(op.protocol_snapshot.upstreamId).toMatch(/^group-/);
  expect(op.upstream_request_id).toMatch(/^[0-9a-f-]{36}$/);
  await f.service.close();
  const restarted = createMaterialService(
    await createMaterialStore(f.database.url),
    f.provider,
    createMaterialUpstream(f.transport),
  );
  try {
    await expect(
      restarted.operation({ userId: 'other', sessionId: 'other' }, op.id),
    ).rejects.toMatchObject({ code: 'MATERIAL_NOT_FOUND' });
    expect(await restarted.operation(f.actor, op.id)).toMatchObject({
      state: 'succeeded',
      resultLocalId: op.target_group_id,
    });
    expect(await restarted.group(f.actor, op.target_group_id!)).toMatchObject({
      state: 'ready',
      name: 'Known after response',
    });
    expect(
      (await restarted.createGroup(f.actor, request, 'Known after response')).operation.state,
    ).toBe('succeeded');
  } finally {
    await restarted.close();
  }
  const calls = f.transport.mock.calls.map(([url]) =>
    new URL(String(url)).searchParams.get('Action'),
  );
  expect(calls.filter((action) => action === 'CreateAssetGroup')).toHaveLength(1);
  expect(calls.filter((action) => action === 'GetAssetGroup')).toHaveLength(1);
  const get = f.transport.mock.calls.find(([url]) => String(url).includes('Action=GetAssetGroup'))!;
  expect(JSON.parse(String(get[1]?.body))).toEqual({ Id: op.protocol_snapshot.upstreamId });
});

it.each([403, 404])(
  'keeps known-create recovery unknown for exact resource %s and does not claim or repeat',
  async (status) => {
    const f = await fixture();
    vi.spyOn(f.store, 'finishCreate').mockRejectedValueOnce(new Error('PG_COMMIT_LOST'));
    const result = await f.service.createGroup(f.actor, randomUUID(), 'Cannot verify');
    f.override(async (action) =>
      action === 'GetAssetGroup'
        ? envelope(action, {}, status, status === 404 ? 'ResourceNotFound' : 'Forbidden')
        : undefined,
    );
    expect(await f.service.operation(f.actor, result.operation.operationId)).toMatchObject({
      state: 'unknown',
      errorCode: status === 404 ? 'UPSTREAM_RESOURCE_NOT_FOUND' : 'PROVIDER_RESOURCE_FORBIDDEN',
    });
    const calls = f.transport.mock.calls.length;
    await Promise.all(
      Array.from({ length: 4 }, () => f.service.operation(f.actor, result.operation.operationId)),
    );
    expect(f.transport).toHaveBeenCalledTimes(calls);
    const op = await f.store.operation(f.actor.userId, result.operation.operationId);
    const group = await f.store.ownedGroup(f.actor.userId, op.target_group_id!);
    expect(group).toMatchObject({ state: 'unknown' });
    expect(
      f.transport.mock.calls.filter(([url]) => String(url).includes('Action=CreateAssetGroup')),
    ).toHaveLength(1);
  },
);

it('does not bind a known-create recovery ID already owned by another user and serializes concurrent recovery', async () => {
  const f = await fixture();
  const existing = await f.create();
  const other = { userId: randomUUID(), sessionId: 'other' };
  await f.provider.save(other, 0, 'synthetic-other-key');
  f.override(async (action) =>
    action === 'CreateAssetGroup' ? envelope(action, { Id: existing.upstreamId }) : undefined,
  );
  const collision = await f.service.createGroup(other, randomUUID(), 'Collision');
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  f.override(async (action) => {
    if (action === 'GetAssetGroup') {
      entered.resolve();
      await release.promise;
    }
    return;
  });
  const first = f.service.operation(other, collision.operation.operationId);
  await entered.promise;
  const before = f.transport.mock.calls.length;
  const rest = await Promise.all(
    Array.from({ length: 5 }, () => f.service.operation(other, collision.operation.operationId)),
  );
  expect(rest.every((op) => op.state === 'unknown')).toBe(true);
  expect(f.transport).toHaveBeenCalledTimes(before);
  release.resolve();
  expect(await first).toMatchObject({ state: 'unknown', errorCode: 'UPSTREAM_RESOURCE_COLLISION' });
  expect(
    (
      await f.pool.query(
        `SELECT g.owner_id FROM mio_material_groups g
         JOIN mio_material_group_bindings b ON b.group_id=g.id
         WHERE b.upstream_group_id=$1`,
        [existing.upstreamId],
      )
    ).rows,
  ).toEqual([{ owner_id: f.actor.userId }]);
});

it('preserves a late known create response even after an expired operation was made unknown', async () => {
  const f = await fixture();
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  f.override(async (action) => {
    if (action === 'CreateAssetGroup') {
      entered.resolve();
      await release.promise;
    }
    return;
  });
  const pending = f.service.createGroup(f.actor, randomUUID(), 'Late known');
  await entered.promise;
  const row = (
    await f.pool.query('SELECT id FROM mio_material_operations WHERE owner_id=$1', [f.actor.userId])
  ).rows[0];
  await f.pool.query(
    "UPDATE mio_material_operations SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
    [row.id],
  );
  expect((await f.store.operation(f.actor.userId, row.id)).state).toBe('unknown');
  release.resolve();
  expect((await pending).operation.state).toBe('unknown');
  const op = await f.store.operation(f.actor.userId, row.id);
  expect(op.protocol_snapshot.upstreamId).toMatch(/^group-/);
  expect(await f.service.operation(f.actor, row.id)).toMatchObject({ state: 'succeeded' });
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=CreateAssetGroup')),
  ).toHaveLength(1);
});

it('reports a busy current-line group binding when concurrent registration sees its creating placeholder', async () => {
  const f = await fixture();
  const group = await f.create();
  const assetId = randomUUID();
  const prefix = Buffer.alloc(1024);
  prefix.writeUInt32BE(20);
  prefix.write('ftyp', 4);
  prefix.write('isom', 8);
  prefix.write('isom', 16);
  const registeringService = createMaterialService(
    f.store,
    f.provider,
    createMaterialUpstream(f.transport),
    {
      readMaterialSource: async (_owner, id) => ({
        assetId: id,
        rawKey: `mio/raw/${id}`,
        rawEtag: 'etag',
        size: prefix.length,
        contentType: 'video/mp4' as const,
        prefix,
      }),
      materialUrl: async () => 'https://cos.example/material',
    },
  );
  await f.pool.query(
    `UPDATE mio_material_group_bindings
        SET state='creating',upstream_group_id=NULL,lease_id=$2,lease_until=clock_timestamp()+interval '60 seconds'
      WHERE owner_id=$1 AND group_id=$3 AND supplier_id='33'`,
    [f.actor.userId, randomUUID(), group.groupId],
  );

  await expect(
    registeringService.register(f.actor, group.groupId, randomUUID(), assetId),
  ).rejects.toMatchObject({
    status: 409,
    code: 'MATERIAL_BUSY',
    publicMessage: '素材组正在同步到当前线路，请稍后重试',
  });
  expect(
    f.transport.mock.calls.filter(([url]) => String(url).includes('Action=CreateAsset&')),
  ).toHaveLength(0);
});
