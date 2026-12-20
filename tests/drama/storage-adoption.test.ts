import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { libraryFixture } from '../asset-library/fixture.ts';
import { DramaDatabase } from '../../src/drama/database.ts';
import { ProjectStore } from '../../src/drama/projects.ts';
import { CopyStore } from '../../src/drama/copies.ts';
import { syncDramaReferences } from '../../src/drama/references.ts';
import { addAssetHolders } from '../../src/asset-library/references.ts';
import { StorageAccounting } from '../../src/assets/storage-store.ts';
import { defaultStoragePolicy } from '../../src/assets/storage.ts';

async function scene() {
  const f = await libraryFixture();
  const owner = f.ownerId;
  const { id } = await f.drama();
  await f.pool.query('INSERT INTO mio_drama_script_workspaces(project_id,owner_id) VALUES($1,$2)', [
    id,
    owner,
  ]);
  const db = new DramaDatabase(f.pool, async () => {
    throw new Error('unexpected voice');
  });
  const projects = new ProjectStore(db);
  const copies = new CopyStore(db);
  const accounting = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  const leases = async () =>
    (
      await f.pool.query(
        `SELECT asset_id,expires_at FROM mio_asset_holders h JOIN mio_assets a ON a.id=h.asset_id AND a.owner_id=h.owner_id
    WHERE h.owner_id=$1 AND holder_type='upload_lease' AND holder_id='upload' ORDER BY asset_id`,
        [owner],
      )
    ).rows;
  const holds = async (projectId: string) =>
    (
      await f.pool.query(
        'SELECT holder_id,asset_id,xmin::text AS version FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2 ORDER BY holder_id,asset_id',
        [owner, 'drama_project:' + projectId],
      )
    ).rows;
  const resolve = async (projectId: string, ...assetIds: string[]) => {
    const res = await f.call('/api/v1/assets/resolve', { assetIds, dramaProjectId: projectId });
    expect(res.status).toBe(200);
    return (await res.json()).assets;
  };
  return { ...f, owner, id, db, projects, copies, accounting, leases, holds, resolve };
}

it('adopts only the saved members of a mixed batch and copies the frozen cover without task pins', async () => {
  const f = await scene();
  const cover = await f.upload(),
    mask = await f.upload(),
    replacement = await f.upload();
  const initial = await f.leases();
  const task = { kind: 'shot-candidate' as const, id: randomUUID() + '/task/' + randomUUID() };
  const input = {
    requestId: randomUUID(),
    name: '封面',
    description: '',
    coverAssetId: cover,
    narratorVoiceRef: null,
    aspectRatio: '16:9',
    creationMode: 'narration',
    visualStyle: '水墨',
    language: 'zh-CN',
    notes: '',
  } as const;
  const project = await f.projects.create(f.owner, input);
  expect(await f.projects.create(f.owner, input)).toEqual(JSON.parse(JSON.stringify(project)));
  expect(await f.leases()).toEqual(initial.filter((row) => row.asset_id !== cover));
  await f.db.write(f.owner, (client) =>
    syncDramaReferences(client, f.owner, project.id, [
      { position: task, assetIds: [mask, cover] },
      { position: { kind: 'source', id: randomUUID() }, assetIds: [replacement] },
    ]),
  );
  expect(await f.leases()).toEqual(initial.filter((row) => row.asset_id === mask));
  const op = await f.copies.create(f.owner, project.id, {
    requestId: randomUUID(),
    baseRevision: project.revision,
  });
  const frozen = await f.holds(op.projectId);
  expect(frozen.map((row) => row.asset_id)).toEqual([cover, replacement]);
  expect(await f.resolve(op.projectId, cover, mask)).toEqual([
    { assetId: cover, available: false },
    { assetId: mask, available: false },
  ]);
  await expect(
    f.projects.purge(f.owner, project.id, {
      baseRevision: project.revision,
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: 'PROJECT_BUSY' });
  await f.projects.patch(f.owner, project.id, {
    baseRevision: project.revision,
    coverAssetId: replacement,
  });
  await f.db.write(f.owner, (client) =>
    syncDramaReferences(client, f.owner, project.id, [{ position: task, assetIds: [] }]),
  );
  expect(await f.leases()).toEqual(initial.filter((row) => row.asset_id === mask));
  await f.copies.round();
  await f.copies.round();
  expect(await f.holds(op.projectId)).toEqual(frozen);
  expect((await f.projects.get(f.owner, op.projectId)).coverAssetId).toBe(cover);
  expect(await f.resolve(op.projectId, cover, mask)).toEqual([
    expect.objectContaining({ assetId: cover, available: true }),
    { assetId: mask, available: false },
  ]);
  expect((await f.resolve(project.id, cover))[0].available).toBe(false);
  expect(await f.accounting.usage(f.owner)).toMatchObject({ usedBytes: 126, objectCount: 3 });
  expect(await f.leases()).toEqual(initial.filter((row) => row.asset_id === mask));
});

it.each(['success', 'archived'])(
  'intersects frozen positions with existing reservations on %s without rebuilding holds',
  async (outcome) => {
    const f = await scene();
    const [a, b, c, d] = [await f.upload(), await f.upload(), await f.upload(), await f.upload()];
    const original = await f.leases();
    const positions = [a, b, c].map((assetId, index) => ({
      type: 'drama_project:' + f.id,
      id: 'source/' + index,
      assetIds: [assetId],
    }));
    // Isolated pre-existing saved positions coexisting with actual ordinary leases.
    await f.transaction((client) => addAssetHolders(client, f.owner, positions));
    const op = await f.copies.create(f.owner, f.id, { requestId: randomUUID(), baseRevision: 1 });
    const reserved = await f.holds(op.projectId);
    expect(reserved.map((row) => row.asset_id)).toEqual([a, b, c]);
    expect(await f.leases()).toEqual(original);
    expect(await f.resolve(op.projectId, a, b)).toEqual([
      { assetId: a, available: false },
      { assetId: b, available: false },
    ]);
    const source = {
      assetId: a,
      context: { type: 'drama_project', id: op.projectId },
      positionId: 'source/0',
    } as const;
    for (const kind of ['business_reference', 'project_upload'] as const) {
      const requestId = randomUUID();
      await expect(
        f.store.personal.save(f.owner, {
          requestId,
          targetFolderId: null,
          sources: [{ ...source, kind }],
        }),
      ).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND', status: 404 });
      expect(
        (
          await f.pool.query('SELECT 1 FROM mio_asset_library_requests WHERE request_id=$1', [
            requestId,
          ])
        ).rows,
      ).toEqual([]);
    }
    if (outcome === 'archived') await f.projects.archive(f.owner, f.id, 1);
    else {
      // Only a still matches. Neither a different position nor a different asset is authority.
      await f.pool.query(
        "DELETE FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2 AND holder_id IN ('source/1','source/2')",
        [f.owner, 'drama_project:' + op.projectId],
      );
      await f.transaction((client) =>
        addAssetHolders(client, f.owner, [
          { type: 'drama_project:' + op.projectId, id: 'source/2', assetIds: [b] },
          { type: 'drama_project:' + op.projectId, id: 'source/1', assetIds: [d] },
        ]),
      );
    }
    const before = await f.holds(op.projectId);
    await f.copies.round();
    await f.copies.round();
    const success = outcome === 'success';
    expect((await f.copies.get(f.owner, op.id)).state).toBe(success ? 'succeeded' : 'failed');
    expect(await f.holds(op.projectId)).toEqual(success ? before : []);
    expect(await f.leases()).toEqual(
      success ? original.filter((row) => row.asset_id !== a) : original,
    );
    expect((await f.resolve(op.projectId, a))[0].available).toBe(success);
    expect((await f.resolve(f.id, a))[0].available).toBe(true);
    expect(await f.accounting.usage(f.owner)).toMatchObject({ usedBytes: 168, objectCount: 4 });
  },
);

it.each(['adoption', 'expiry'])('serializes cover adoption and expiry, %s first', async (first) => {
  const f = await scene();
  const assetId = await f.upload();
  const expire =
    "UPDATE mio_assets SET created_at=now()-interval '25 hours',expires_at=statement_timestamp() WHERE id=$1";
  if (first === 'adoption') {
    let reconcile: Promise<void> | undefined;
    await f.db.write(f.owner, async (client) => {
      await syncDramaReferences(client, f.owner, f.id, [
        { position: { kind: 'cover' }, assetIds: [assetId] },
      ]);
      await client.query('UPDATE mio_drama_projects SET cover_asset_id=$1 WHERE id=$2', [
        assetId,
        f.id,
      ]);
      await client.query(expire, [assetId]);
      reconcile = f.accounting.reconcileOwner(f.owner);
      await f.waitForBlocked((await client.query('SELECT pg_backend_pid() pid')).rows[0].pid);
    });
    await reconcile;
    expect(await f.accounting.usage(f.owner)).toMatchObject({ usedBytes: 42, objectCount: 1 });
    expect((await f.resolve(f.id, assetId))[0].available).toBe(true);
    const replacement = await f.upload();
    await f.projects.patch(f.owner, f.id, { baseRevision: 1, coverAssetId: replacement });
    expect((await f.holds(f.id)).map((row) => row.asset_id)).toEqual([replacement]);
    expect(await f.accounting.usage(f.owner)).toMatchObject({ usedBytes: 42, objectCount: 1 });
    await f.projects.patch(f.owner, f.id, { baseRevision: 2, coverAssetId: null });
  } else {
    await f.pool.query(expire, [assetId]);
    const gate = await f.pool.connect();
    try {
      await gate.query('BEGIN');
      const pid = (
        await gate.query(
          "SELECT pg_backend_pid() pid FROM mio_asset_holders WHERE asset_id=$1 AND holder_type='upload_lease' FOR UPDATE",
          [assetId],
        )
      ).rows[0].pid;
      const reconcile = f.accounting.reconcileOwner(f.owner);
      const blocked = await f.waitForBlocked(pid);
      const adopt = f.projects.patch(f.owner, f.id, { baseRevision: 1, coverAssetId: assetId });
      await f.waitForBlocked(blocked);
      await gate.query('COMMIT');
      await expect(adopt).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
      await reconcile;
    } finally {
      await gate.query('ROLLBACK');
      gate.release();
    }
  }
  expect(await f.leases()).toEqual([]);
  expect(await f.holds(f.id)).toEqual([]);
  expect(await f.accounting.usage(f.owner)).toMatchObject({ usedBytes: 0, objectCount: 0 });
});
