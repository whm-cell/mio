import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { expect, it, vi } from 'vitest';
import { personalFixture } from '../asset-library/personal-fixture.ts';

it('restores 200 case variants in input order with bounded SQL and normalized name probes', async () => {
  const f = await personalFixture();
  const name = 'mixedcase';
  await f.personal.createFolder(f.ownerId, { name, parentId: null });
  await f.personal.createFolder(f.ownerId, { name: name + ' 副本 2', parentId: null });
  const ids = Array.from({ length: 200 }, (_, variant) => ({
    folderId: randomUUID(),
    batchId: randomUUID(),
    name: [...name]
      .map((letter, bit) => (variant & (1 << bit) ? letter.toUpperCase() : letter))
      .join(''),
  }));
  await f.pool.query(
    `WITH frozen AS MATERIALIZED (
      SELECT "folderId" AS id,"batchId" AS batch_id,name,2 AS display_depth,
        NULL::uuid AS parent_id,1 AS revision,'active' AS state
      FROM jsonb_to_recordset($2::jsonb) AS r("folderId" uuid,"batchId" uuid,name text)
    ), batches AS (
      INSERT INTO mio_recycle_batches(id,owner_id,root_kind,root_id,state,deleted_at,expires_at,original_snapshot)
      SELECT batch_id,$1,'folder',id,'open',now(),now()+interval '30 days',to_jsonb(frozen)-'batch_id'
      FROM frozen RETURNING id
    ), folders AS (
      INSERT INTO mio_personal_folders(id,owner_id,parent_id,name,display_depth,state,recycle_batch_id)
      SELECT f.id,$1,f.parent_id,f.name,f.display_depth,'recycled',b.id
      FROM frozen f JOIN batches b ON b.id=f.batch_id
    )
    INSERT INTO mio_recycle_members(owner_id,batch_id,member_kind,member_id,original_snapshot)
    SELECT $1,b.id,'folder',f.id,to_jsonb(f)-'batch_id' FROM frozen f JOIN batches b ON b.id=f.batch_id`,
    [f.ownerId, JSON.stringify(ids)],
  );
  const order = ids.toReversed();
  const body = { requestId: randomUUID(), batchIds: order.map(({ batchId }) => batchId) };
  const queries = vi.spyOn(Client.prototype, 'query');
  const has = Set.prototype.has;
  let probes = 0;
  const lookups = vi.spyOn(Set.prototype, 'has').mockImplementation(function (
    this: Set<unknown>,
    value: unknown,
  ) {
    if (typeof value === 'string' && /^mixedcase(?: 副本(?: \d+)?)?$/.test(value)) probes++;
    return has.call(this, value);
  });
  let response: Response;
  let queryCount: number;
  try {
    response = await f.call('/api/v1/recycle-bin/restores', body);
    queryCount = queries.mock.calls.length;
  } finally {
    lookups.mockRestore();
    queries.mockRestore();
  }
  expect(response.status).toBe(200);
  expect(queryCount).toBeLessThanOrEqual(25);
  expect(probes).toBe(202);
  process.stdout.write(
    `200 mixed-case restores used ${queryCount} SQL statements and ${probes} name probes\n`,
  );

  const { items } = await response.json();
  expect(items).toEqual(
    order.map(({ batchId, name }, index) => ({
      recycleBatchId: batchId,
      kind: 'folder',
      actualParentId: null,
      actualPath: [{ folderId: null, name: '我的资产', displayDepth: 1 }],
      actualName: index === 0 ? name + ' 副本' : name + ' 副本 ' + (index + 2),
      renamed: true,
      fallbackToRoot: false,
    })),
  );
  const restored = new Map(
    (
      await f.pool.query<{ id: string; state: string; name: string; revision: number }>(
        'SELECT id,name,state,revision FROM mio_personal_folders WHERE owner_id=$1 AND id=ANY($2::uuid[])',
        [f.ownerId, ids.map(({ folderId }) => folderId)],
      )
    ).rows.map((row) => [row.id, row]),
  );
  expect(order.map(({ folderId }) => restored.get(folderId))).toEqual(
    order.map(({ folderId }, index) => ({
      id: folderId,
      name: items[index].actualName,
      state: 'active',
      revision: 2,
    })),
  );
  expect(await (await f.call('/api/v1/recycle-bin/restores', body)).json()).toEqual({ items });
});

it('reads sibling names only for resolved folder destinations and skips names when restoring an item', async () => {
  const f = await personalFixture();
  const parent = await f.personal.createFolder(f.ownerId, { name: '父级', parentId: null });
  const child = await f.personal.createFolder(f.ownerId, {
    name: '原名',
    parentId: parent.folderId,
  });
  const history = await f.history({ displayName: '单文件.png' });
  const file = (
    await f.personal.save(f.ownerId, {
      requestId: randomUUID(),
      targetFolderId: parent.folderId,
      sources: [{ kind: 'generation_history', historyId: history.historyId }],
    })
  ).items[0]!;
  const remove = (items: Parameters<typeof f.personal.operate>[2]['items']) =>
    f.personal.operate(f.ownerId, 'deletions', {
      requestId: randomUUID(),
      items,
      targetFolderId: null,
    });
  const deleted = (
    await remove([{ kind: 'folder', folderId: child.folderId, baseRevision: child.revision }])
  ).recycleBatchIds;
  const fileBatch = (
    await remove([{ kind: 'item', libraryItemId: file.libraryItemId, baseRevision: file.revision }])
  ).recycleBatchIds;
  await f.personal.createFolder(f.ownerId, { name: '原名', parentId: parent.folderId });
  await f.personal.createFolder(f.ownerId, { name: '原名 副本', parentId: null });

  const restore = async (batchIds: readonly string[]) => {
    const queries = vi.spyOn(Client.prototype, 'query');
    try {
      const response = await f.call('/api/v1/recycle-bin/restores', {
        requestId: randomUUID(),
        batchIds,
      });
      expect(response.status).toBe(200);
      return {
        item: (await response.json()).items[0],
        statements: queries.mock.calls.filter(
          ([sql]) => typeof sql === 'string' && sql.includes('lower(btrim(name))'),
        ),
      };
    } finally {
      queries.mockRestore();
    }
  };
  const fileRestore = await restore(fileBatch);
  expect(fileRestore.item).toMatchObject({
    actualParentId: parent.folderId,
    actualName: file.name,
  });
  expect(fileRestore.statements).toEqual([]);
  const childRestore = await restore(deleted);
  expect(childRestore.item).toMatchObject({
    actualParentId: parent.folderId,
    actualName: '原名 副本',
    renamed: true,
  });
  expect(childRestore.statements).toHaveLength(2);
  const listing = childRestore.statements.find(
    ([sql]) => typeof sql === 'string' && sql.includes('AS normalized,state'),
  );
  expect(listing?.[1]).toEqual([f.ownerId, [parent.folderId], false, deleted]);
});
