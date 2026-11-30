import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { personalLibrarySchemaSQL } from '../../src/asset-library/personal-schema.ts';
import { PersonalFolders } from '../../src/asset-library/personal-folders.ts';
import type { PersonalSelection } from '../../src/asset-library/personal-folders.ts';
import { authDatabase } from '../support/auth-database.ts';

const folderSelection = (folderId: string, revision = '0'): PersonalSelection => ({
  kind: 'folder',
  folderId,
  revision,
});
const fileSelection = (libraryItemId: string, revision = '0'): PersonalSelection => ({
  kind: 'file',
  libraryItemId,
  revision,
});
async function fixture() {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.url });
  await pool.query(assetSchemaSQL);
  await pool.query(assetLibrarySchemaSQL);
  await pool.query(personalLibrarySchemaSQL);
  const store = new PersonalFolders(pool, 'test-secret');
  const asset = randomUUID();
  await pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
    VALUES($1,'owner','original.mp4','video/mp4',123,$2,$3,'ready',now())`,
    [asset, `staging/${asset}`, `raw/${asset}`],
  );
  return {
    pool,
    store,
    asset,
    folder: (name: string, parent: string | null = null, owner = 'owner') =>
      store.create(owner, randomUUID(), parent, name),
    async file(parent: string | null = null, name = 'file.mp4', id: string = randomUUID()) {
      await pool.query(
        `INSERT INTO mio_personal_items(id,owner_id,folder_id,asset_id,name,name_key,source_kind,source_id)
        VALUES($1,'owner',$2,$3,$4,$5,'generation_history',$6)`,
        [id, parent, asset, name, name.toLowerCase(), randomUUID()],
      );
      await pool.query(
        `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
        VALUES($1,'owner',$2,'personal-library-item',$3,'source')`,
        [randomUUID(), asset, id],
      );
      return id;
    },
    async close() {
      await pool.end();
      await db.close();
    },
  };
}
async function snapshot(pool: Pool) {
  return (
    await pool.query(`SELECT
    (SELECT jsonb_agg(f ORDER BY id) FROM mio_personal_folders f) AS folders,
    (SELECT jsonb_agg(i ORDER BY id) FROM mio_personal_items i) AS items,
    (SELECT jsonb_agg(r ORDER BY id) FROM mio_library_references r) AS references,
    (SELECT count(*)::integer FROM mio_personal_operation_requests) AS requests`)
  ).rows[0];
}

it('renames files with optimistic revisions, permits duplicate names and preserves original media and references', async () => {
  const f = await fixture();
  try {
    const id = await f.file();
    await f.file(null, 'same.mp4');
    const before = await snapshot(f.pool);
    const renamed = await f.store.renameItem('owner', id, '0', '  same.mp4  ');
    expect(renamed).toMatchObject({
      kind: 'file',
      libraryItemId: id,
      assetId: f.asset,
      name: 'same.mp4',
      revision: '1',
      size: 123,
      contentType: 'video/mp4',
    });
    expect(
      (await f.store.listNodes('owner', null, 50)).items.filter((item) => item.name === 'same.mp4'),
    ).toHaveLength(2);
    await expect(f.store.renameItem('owner', id, '0', 'stale')).rejects.toMatchObject({
      code: 'REVISION_CONFLICT',
    });
    await expect(f.store.renameItem('other', id, '1', 'forged')).rejects.toMatchObject({
      code: 'ITEM_NOT_FOUND',
    });
    for (const name of ['', 'a/b', 'a\\b', 'x\u0001', '景'.repeat(86)])
      await expect(f.store.renameItem('owner', id, '1', name)).rejects.toMatchObject({
        code: 'ITEM_NAME_INVALID',
      });
    expect((await snapshot(f.pool)).references).toEqual(before.references);
    expect(
      (await f.pool.query('SELECT filename FROM mio_assets WHERE id=$1', [f.asset])).rows[0],
    ).toEqual({ filename: 'original.mp4' });
  } finally {
    await f.close();
  }
});

it('moves normalized roots atomically, updates descendant depths and folder revisions, and replays old receipts', async () => {
  const f = await fixture();
  try {
    const root = await f.folder('root');
    const child = await f.folder('child', root.folderId);
    const leaf = await f.folder('leaf', child.folderId);
    const nestedFile = await f.file(child.folderId);
    const standalone = await f.file();
    const target = await f.folder('target');
    const before = await snapshot(f.pool);
    const selection = [
      fileSelection(nestedFile),
      folderSelection(child.folderId),
      folderSelection(root.folderId),
      fileSelection(standalone),
      folderSelection(root.folderId),
    ];
    const requestId = randomUUID();
    const result = await f.store.transfer('owner', requestId, target.folderId, selection, 'move');
    expect(result.items).toMatchObject([
      {
        kind: 'folder',
        folderId: root.folderId,
        parentId: target.folderId,
        displayDepth: 3,
        revision: '1',
      },
      { kind: 'file', libraryItemId: standalone, folderId: target.folderId, revision: '1' },
    ]);
    const detail = await f.store.details('owner', leaf.folderId);
    expect(detail.breadcrumbs.map((folder) => folder.folderId)).toEqual([
      target.folderId,
      root.folderId,
      child.folderId,
      leaf.folderId,
    ]);
    expect(detail.breadcrumbs.map((folder) => folder.displayDepth)).toEqual([2, 3, 4, 5]);
    expect((await f.store.get('owner', child.folderId)).revision).toBe('1');
    expect((await f.store.get('owner', leaf.folderId)).revision).toBe('1');
    expect(
      (
        await f.pool.query('SELECT folder_id,revision FROM mio_personal_items WHERE id=$1', [
          nestedFile,
        ])
      ).rows[0],
    ).toEqual({ folder_id: child.folderId, revision: '0' });
    expect((await snapshot(f.pool)).references).toEqual(before.references);
    expect(await f.store.transfer('owner', requestId, target.folderId, selection, 'move')).toEqual(
      result,
    );
    const sameParent = await f.store.transfer(
      'owner',
      randomUUID(),
      target.folderId,
      [folderSelection(root.folderId, '1'), fileSelection(standalone, '1')],
      'move',
    );
    expect(sameParent).toEqual(result);
    await expect(
      f.store.transfer('owner', requestId, null, selection, 'move'),
    ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    await expect(
      f.store.transfer('owner', requestId, target.folderId, selection, 'copy'),
    ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    await expect(
      f.store.transfer(
        'owner',
        randomUUID(),
        null,
        [folderSelection(root.folderId, '1'), fileSelection(nestedFile, '9')],
        'move',
      ),
    ).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
  } finally {
    await f.close();
  }
});

it('copies an independent active subtree with new IDs, inherited provenance, new holds and safe concurrent names', async () => {
  const f = await fixture();
  try {
    const root = await f.folder('root');
    const child = await f.folder('child', root.folderId);
    const id = await f.file(child.folderId);
    await f.file(child.folderId, 'file.mp4');
    const deleted = await f.folder('deleted', root.folderId);
    const deletedFile = await f.file(root.folderId, 'deleted.mp4');
    await f.pool.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
      deleted.folderId,
    ]);
    await f.pool.query('UPDATE mio_personal_items SET deleted_at=now() WHERE id=$1', [deletedFile]);
    const before = await snapshot(f.pool);
    const requestId = randomUUID();
    const selection = [
      folderSelection(root.folderId),
      folderSelection(child.folderId),
      fileSelection(id),
    ];
    const parallel = await Promise.all(
      Array.from({ length: 5 }, () =>
        f.store.transfer('owner', requestId, null, selection, 'copy'),
      ),
    );
    for (const result of parallel) expect(result).toEqual(parallel[0]);
    const rootCopy = parallel[0]!.items[0]!;
    expect(rootCopy).toMatchObject({
      kind: 'folder',
      name: 'root 副本',
      parentId: null,
      displayDepth: 2,
      revision: '0',
    });
    if (rootCopy.kind !== 'folder') throw new Error('expected folder');
    expect(rootCopy.folderId).not.toBe(root.folderId);
    const children = (await f.store.listNodes('owner', rootCopy.folderId, 50)).items;
    expect(children).toHaveLength(1);
    const copiedChild = children[0]!;
    if (copiedChild.kind !== 'folder') throw new Error('expected child folder');
    expect(copiedChild.name).toBe('child');
    expect(copiedChild.folderId).not.toBe(child.folderId);
    const files = (await f.store.listNodes('owner', copiedChild.folderId, 50)).items;
    expect(files).toHaveLength(2);
    for (const file of files) {
      expect(file).toMatchObject({
        kind: 'file',
        assetId: f.asset,
        name: 'file.mp4',
        revision: '0',
      });
      if (file.kind !== 'file') throw new Error('expected file');
      expect(before.items.map((item: { id: string }) => item.id)).not.toContain(file.libraryItemId);
      const row = (
        await f.pool.query('SELECT source_kind,source_id FROM mio_personal_items WHERE id=$1', [
          file.libraryItemId,
        ])
      ).rows[0];
      expect(before.items).toEqual(expect.arrayContaining([expect.objectContaining(row)]));
      expect(
        (
          await f.pool.query(
            `SELECT 1 FROM mio_library_references WHERE resource_id=$1 AND asset_id=$2 AND consumer_kind='personal-library-item' AND position_key='source'`,
            [file.libraryItemId, f.asset],
          )
        ).rowCount,
      ).toBe(1);
    }
    const more = await Promise.all(
      Array.from({ length: 3 }, () =>
        f.store.transfer('owner', randomUUID(), null, [folderSelection(root.folderId)], 'copy'),
      ),
    );
    expect(new Set(more.flatMap((result) => result.items.map((item) => item.name)))).toEqual(
      new Set(['root 副本 2', 'root 副本 3', 'root 副本 4']),
    );
    expect((await f.pool.query('SELECT id FROM mio_assets')).rowCount).toBe(1);
    expect((await f.pool.query('SELECT id FROM mio_library_history')).rowCount).toBe(0);
  } finally {
    await f.close();
  }
});

it('rejects cycles, depth overflow, stale versions and target conflicts without changing any node', async () => {
  const f = await fixture();
  try {
    const root = await f.folder('root');
    const child = await f.folder('child', root.folderId);
    const target = await f.folder('target');
    const conflict = await f.folder(' ROOT ', target.folderId);
    let deep = target;
    for (let depth = 3; depth <= 9; depth++) deep = await f.folder(`depth-${depth}`, deep.folderId);
    const id = await f.file();
    const before = await snapshot(f.pool);
    for (const kind of ['move', 'copy'] as const) {
      for (const targetId of [root.folderId, child.folderId])
        await expect(
          f.store.transfer('owner', randomUUID(), targetId, [folderSelection(root.folderId)], kind),
        ).rejects.toMatchObject({ code: 'FOLDER_CYCLE' });
      await expect(
        f.store.transfer(
          'owner',
          randomUUID(),
          deep.folderId,
          [folderSelection(root.folderId)],
          kind,
        ),
      ).rejects.toMatchObject({ code: 'FOLDER_DEPTH_EXCEEDED' });
      await expect(
        f.store.transfer(
          'owner',
          randomUUID(),
          target.folderId,
          [fileSelection(id), folderSelection(root.folderId, '1')],
          kind,
        ),
      ).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    }
    await expect(
      f.store.transfer(
        'owner',
        randomUUID(),
        target.folderId,
        [fileSelection(id), folderSelection(root.folderId)],
        'move',
      ),
    ).rejects.toMatchObject({ code: 'FOLDER_NAME_CONFLICT' });
    expect(await snapshot(f.pool)).toEqual(before);
    expect((await f.store.get('owner', conflict.folderId)).name).toBe('ROOT');
  } finally {
    await f.close();
  }
});

it('allows a leaf directory at depth 10 and files there while rejecting an additional directory level', async () => {
  const f = await fixture();
  try {
    let target = await f.folder('depth-2');
    for (let depth = 3; depth <= 9; depth++)
      target = await f.folder(`depth-${depth}`, target.folderId);
    const source = await f.folder('leaf');
    const id = await f.file(source.folderId);
    const moved = await f.store.transfer(
      'owner',
      randomUUID(),
      target.folderId,
      [folderSelection(source.folderId)],
      'move',
    );
    expect(moved.items[0]).toMatchObject({ kind: 'folder', displayDepth: 10 });
    expect((await f.store.details('owner', source.folderId)).breadcrumbs).toHaveLength(9);
    const copied = await f.store.transfer(
      'owner',
      randomUUID(),
      source.folderId,
      [fileSelection(id)],
      'copy',
    );
    expect(copied.items[0]).toMatchObject({
      kind: 'file',
      folderId: source.folderId,
      assetId: f.asset,
    });
    await expect(
      f.store.transfer(
        'owner',
        randomUUID(),
        source.folderId,
        [folderSelection(target.folderId)],
        'copy',
      ),
    ).rejects.toMatchObject({ code: 'FOLDER_CYCLE' });
    const extra = await f.folder('extra');
    await expect(
      f.store.transfer(
        'owner',
        randomUUID(),
        source.folderId,
        [folderSelection(extra.folderId)],
        'copy',
      ),
    ).rejects.toMatchObject({ code: 'FOLDER_DEPTH_EXCEEDED' });
  } finally {
    await f.close();
  }
});

it('serializes opposing moves so two individually valid requests cannot form a cycle', async () => {
  const f = await fixture();
  try {
    const a = await f.folder('a');
    const b = await f.folder('b');
    const results = await Promise.allSettled([
      f.store.transfer('owner', randomUUID(), b.folderId, [folderSelection(a.folderId)], 'move'),
      f.store.transfer('owner', randomUUID(), a.folderId, [folderSelection(b.folderId)], 'move'),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toEqual([
      expect.objectContaining({ reason: expect.objectContaining({ code: 'FOLDER_CYCLE' }) }),
    ]);
    expect((await f.store.details('owner', a.folderId)).breadcrumbs.length).toBeLessThanOrEqual(2);
    expect((await f.store.details('owner', b.folderId)).breadcrumbs.length).toBeLessThanOrEqual(2);
  } finally {
    await f.close();
  }
});

it('isolates owners, deleted ancestors, missing items and unready originals for every mutation', async () => {
  const f = await fixture();
  try {
    const parent = await f.folder('parent');
    const child = await f.folder('child', parent.folderId);
    const id = await f.file(child.folderId);
    const other = await f.folder('other', null, 'other');
    const before = await snapshot(f.pool);
    for (const kind of ['move', 'copy'] as const) {
      await expect(
        f.store.transfer('other', randomUUID(), null, [fileSelection(id)], kind),
      ).rejects.toMatchObject({ code: 'ITEM_NOT_FOUND' });
      await expect(
        f.store.transfer('other', randomUUID(), null, [folderSelection(child.folderId)], kind),
      ).rejects.toMatchObject({ code: 'FOLDER_NOT_FOUND' });
      await expect(
        f.store.transfer('owner', randomUUID(), other.folderId, [fileSelection(id)], kind),
      ).rejects.toMatchObject({ code: 'FOLDER_NOT_FOUND' });
      await expect(
        f.store.transfer('owner', randomUUID(), null, [fileSelection(randomUUID())], kind),
      ).rejects.toMatchObject({ code: 'ITEM_NOT_FOUND' });
      await expect(
        f.store.transfer(
          'owner',
          randomUUID(),
          null,
          [fileSelection(id), fileSelection(id, '1')],
          kind,
        ),
      ).rejects.toMatchObject({ code: 'BODY_INVALID' });
      await expect(f.store.transfer('owner', randomUUID(), null, [], kind)).rejects.toMatchObject({
        code: 'BODY_INVALID',
      });
    }
    expect(await snapshot(f.pool)).toEqual(before);
    await f.pool.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
      parent.folderId,
    ]);
    await expect(f.store.renameItem('owner', id, '0', 'gone')).rejects.toMatchObject({
      code: 'FOLDER_NOT_FOUND',
    });
    for (const kind of ['move', 'copy'] as const)
      await expect(
        f.store.transfer('owner', randomUUID(), null, [fileSelection(id)], kind),
      ).rejects.toMatchObject({ code: 'FOLDER_NOT_FOUND' });
    await f.pool.query('UPDATE mio_personal_folders SET deleted_at=NULL WHERE id=$1', [
      parent.folderId,
    ]);
    await f.pool.query("UPDATE mio_assets SET state='expired' WHERE id=$1", [f.asset]);
    for (const kind of ['move', 'copy'] as const)
      await expect(
        f.store.transfer('owner', randomUUID(), null, [folderSelection(parent.folderId)], kind),
      ).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' });
    await f.pool.query('UPDATE mio_personal_items SET deleted_at=now() WHERE id=$1', [id]);
    await expect(f.store.renameItem('owner', id, '0', 'gone')).rejects.toMatchObject({
      code: 'ITEM_NOT_FOUND',
    });
  } finally {
    await f.close();
  }
});

it('bounds a whole normalized batch to 1000 nodes and accepts exactly the bound', async () => {
  const f = await fixture();
  try {
    const root = await f.folder('big');
    const target = await f.folder('target');
    await f.pool.query(
      `INSERT INTO mio_personal_items(id,owner_id,folder_id,asset_id,name,name_key)
      SELECT gen_random_uuid(),'owner',$1,$2,'bulk.mp4','bulk.mp4' FROM generate_series(1,1000)`,
      [root.folderId, f.asset],
    );
    const before = await snapshot(f.pool);
    for (const kind of ['move', 'copy'] as const)
      await expect(
        f.store.transfer(
          'owner',
          randomUUID(),
          target.folderId,
          [folderSelection(root.folderId)],
          kind,
        ),
      ).rejects.toMatchObject({ code: 'SUBTREE_LIMIT_EXCEEDED' });
    expect(await snapshot(f.pool)).toEqual(before);
    await f.pool.query(
      'DELETE FROM mio_personal_items WHERE id=(SELECT id FROM mio_personal_items LIMIT 1)',
    );
    const copied = await f.store.transfer(
      'owner',
      randomUUID(),
      target.folderId,
      [folderSelection(root.folderId)],
      'copy',
    );
    expect(copied.items).toHaveLength(1);
    expect((await f.pool.query('SELECT id FROM mio_personal_items')).rowCount).toBe(1998);
    expect((await f.pool.query('SELECT id FROM mio_library_references')).rowCount).toBe(999);
  } finally {
    await f.close();
  }
}, 30000);

it('rolls back whole trees, held references and receipts on late copy or move failure', async () => {
  const f = await fixture();
  try {
    const root = await f.folder('root');
    await f.folder('child', root.folderId);
    await f.file(root.folderId);
    const standalone = await f.file();
    const target = await f.folder('target');
    await f.pool
      .query(`CREATE FUNCTION reject_personal_mutation() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN RAISE EXCEPTION 'injected-mutation-failure'; END $fn$;
      CREATE TRIGGER reject_personal_copy BEFORE INSERT ON mio_library_references FOR EACH ROW EXECUTE FUNCTION reject_personal_mutation();
      CREATE TRIGGER reject_personal_move BEFORE UPDATE ON mio_personal_items FOR EACH ROW EXECUTE FUNCTION reject_personal_mutation()`);
    const before = await snapshot(f.pool);
    for (const kind of ['copy', 'move'] as const) {
      await expect(
        f.store.transfer(
          'owner',
          randomUUID(),
          target.folderId,
          [folderSelection(root.folderId), fileSelection(standalone)],
          kind,
        ),
      ).rejects.toThrow('injected-mutation-failure');
      expect(await snapshot(f.pool)).toEqual(before);
    }
  } finally {
    await f.close();
  }
});

it('keeps typed folder and file identities separate even when their UUID values coincide', async () => {
  const f = await fixture();
  try {
    const root = await f.folder('same-id');
    const child = await f.folder('child', root.folderId);
    await f.file(child.folderId, 'same-id.mp4', root.folderId);
    const target = await f.folder('target');
    const result = await f.store.transfer(
      'owner',
      randomUUID(),
      target.folderId,
      [folderSelection(root.folderId)],
      'copy',
    );
    const copiedRoot = result.items[0]!;
    if (copiedRoot.kind !== 'folder') throw new Error('expected folder');
    expect(copiedRoot.name).toBe('same-id');
    const copiedChild = (await f.store.listNodes('owner', copiedRoot.folderId, 50)).items[0]!;
    if (copiedChild.kind !== 'folder') throw new Error('expected folder');
    const file = (await f.store.listNodes('owner', copiedChild.folderId, 50)).items[0]!;
    expect(file).toMatchObject({ kind: 'file', folderId: copiedChild.folderId, assetId: f.asset });
    expect((await f.store.listNodes('owner', target.folderId, 50)).items).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it('never exposes a partially copied tree while reference writes are blocked', async () => {
  const f = await fixture();
  const blocker = await f.pool.connect();
  let copying: ReturnType<PersonalFolders['transfer']> | undefined;
  try {
    const root = await f.folder('root');
    await f.folder('child', root.folderId);
    await f.file(root.folderId);
    const target = await f.folder('target');
    const before = await snapshot(f.pool);
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE mio_library_references IN SHARE MODE');
    copying = f.store.transfer(
      'owner',
      randomUUID(),
      target.folderId,
      [folderSelection(root.folderId)],
      'copy',
    );
    let waiting = false;
    for (let i = 0; i < 200; i++) {
      const blocked = await f.pool
        .query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
        AND usename=current_user AND wait_event_type='Lock' AND query LIKE 'INSERT INTO mio_library_references%'`);
      if (blocked.rowCount) {
        waiting = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(waiting).toBe(true);
    expect(await snapshot(f.pool)).toEqual(before);
    expect((await f.store.listNodes('owner', target.folderId, 50)).items).toEqual([]);
    await blocker.query('COMMIT');
    const result = await copying;
    expect(result.items).toHaveLength(1);
    expect((await f.store.listNodes('owner', target.folderId, 50)).items).toEqual(result.items);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    if (copying) await copying;
    await f.close();
  }
});

it('preserves full Unicode names within 255 bytes when allocating copy suffixes', async () => {
  const f = await fixture();
  try {
    const root = await f.folder('景'.repeat(85));
    const result = await f.store.transfer(
      'owner',
      randomUUID(),
      null,
      [folderSelection(root.folderId)],
      'copy',
    );
    expect(result.items[0]!.name).toBe('景'.repeat(82) + ' 副本');
    expect(Buffer.byteLength(result.items[0]!.name)).toBeLessThanOrEqual(255);
    const second = await f.store.transfer(
      'owner',
      randomUUID(),
      null,
      [folderSelection(root.folderId)],
      'copy',
    );
    expect(second.items[0]!.name).toBe('景'.repeat(82) + ' 副本 2');
  } finally {
    await f.close();
  }
});
