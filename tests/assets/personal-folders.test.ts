import { createHmac, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import {
  personalLibrarySchemaSQL,
  checkPersonalLibrarySchema,
} from '../../src/asset-library/personal-schema.ts';
import { PersonalFolders } from '../../src/asset-library/personal-folders.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { authDatabase } from '../support/auth-database.ts';

async function asset(pool: Pool, owner: string, state = 'ready', raw = true) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
     VALUES($1,$2,'source.mp4','video/mp4',123,$3,$4,$5,now())`,
    [id, owner, `staging/${id}`, raw ? `raw/${id}` : null, state],
  );
  return id;
}
async function item(
  pool: Pool,
  owner: string,
  folderId: string | null,
  assetId: string,
  name: string,
) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO mio_personal_items(id,owner_id,folder_id,asset_id,name,name_key) VALUES($1,$2,$3,$4,$5,$6)`,
    [id, owner, folderId, assetId, name, name.toLowerCase()],
  );
  return id;
}
async function fixture() {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.url });
  await pool.query(assetSchemaSQL);
  await pool.query(assetLibrarySchemaSQL);
  await pool.query(personalLibrarySchemaSQL);
  return {
    pool,
    folders: new PersonalFolders(pool, 'test-secret'),
    async close() {
      await pool.end();
      await db.close();
    },
  };
}

function signed(value: unknown, owner = 'owner', folderId: string | null = null) {
  const body = Buffer.from(JSON.stringify(value)).toString('base64url');
  const mac = createHmac('sha256', 'test-secret')
    .update(JSON.stringify(['personal-nodes-v1', owner, folderId ?? 'root', body]))
    .digest('base64url');
  return `${body}.${mac}`;
}

it('preserves personal recycle snapshots across migration reruns and enforces batch identity', async () => {
  const f = await fixture();
  try {
    const folder = await f.folders.create('owner', randomUUID(), null, '原目录');
    const original = await asset(f.pool, 'owner');
    const file = await item(f.pool, 'owner', folder.folderId, original, '原文件.mp4');
    const secondFile = await item(f.pool, 'owner', folder.folderId, original, '另一个.mp4');
    const batch = randomUUID();
    await f.pool.query(
      `INSERT INTO mio_personal_recycle_batches
      (id,owner_id,kind,root_folder_id,deleted_at,expires_at)
      VALUES($1,'owner','folder',$2,now(),now()+interval '30 days')`,
      [batch, folder.folderId],
    );
    await f.pool.query(
      `INSERT INTO mio_personal_recycle_folders
      (batch_id,owner_id,folder_id,parent_id,name,name_key,display_depth)
      VALUES($1,'owner',$2,NULL,'原目录','原目录',2)`,
      [batch, folder.folderId],
    );
    await f.pool.query(
      `INSERT INTO mio_personal_recycle_items
      (batch_id,owner_id,item_id,folder_id,asset_id,name,name_key)
      VALUES($1,'owner',$2,$3,$4,'原文件.mp4','原文件.mp4')`,
      [batch, file, folder.folderId, original],
    );
    const before = (
      await f.pool.query('SELECT * FROM mio_personal_recycle_items WHERE batch_id=$1', [batch])
    ).rows;
    await f.pool.query(personalLibrarySchemaSQL);
    expect(
      (await f.pool.query('SELECT * FROM mio_personal_recycle_items WHERE batch_id=$1', [batch]))
        .rows,
    ).toEqual(before);
    await expect(
      f.pool.query(
        `INSERT INTO mio_personal_recycle_batches
      (id,owner_id,kind,root_folder_id,deleted_at,expires_at)
      VALUES($1,'owner','folder',$2,now(),now()+interval '30 days')`,
        [randomUUID(), folder.folderId],
      ),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      f.pool.query(
        `INSERT INTO mio_personal_recycle_items
      (batch_id,owner_id,item_id,folder_id,asset_id,name,name_key)
      VALUES($1,'other',$2,$3,$4,'x','x')`,
        [batch, secondFile, folder.folderId, original],
      ),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      f.pool.query(
        `INSERT INTO mio_personal_recycle_batches
      (id,owner_id,kind,root_item_id,deleted_at,expires_at)
      VALUES($1,'owner','file',$2,now(),now()+interval '29 days')`,
        [randomUUID(), file],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  } finally {
    await f.close();
  }
});

it('serializes idempotent creation, sibling uniqueness, depth and revision for personal folders', async () => {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.url });
  try {
    await pool.query(assetSchemaSQL);
    await pool.query(assetLibrarySchemaSQL);
    const existingAsset = await asset(pool, 'owner');
    await pool.query(personalLibrarySchemaSQL);
    await pool.query(personalLibrarySchemaSQL);
    await checkPersonalLibrarySchema(pool);
    expect(
      (await pool.query('SELECT id FROM mio_assets WHERE id=$1', [existingAsset])).rowCount,
    ).toBe(1);
    const folders = new PersonalFolders(pool, 'test-secret');
    const request = randomUUID();
    const repeated = await Promise.all(
      Array.from({ length: 8 }, () => folders.create('owner', request, null, '  景色  ')),
    );
    expect(new Set(repeated.map((item) => item.folderId)).size).toBe(1);
    expect(repeated[0]).toMatchObject({ name: '景色', displayDepth: 2, revision: '0' });
    await expect(folders.create('owner', request, null, 'other')).rejects.toMatchObject({
      code: 'REQUEST_CONFLICT',
    });
    const race = await Promise.allSettled([
      folders.create('owner', randomUUID(), null, 'AB'),
      folders.create('owner', randomUUID(), null, ' ab '),
    ]);
    expect(race.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(race.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const first = repeated[0]!;
    expect((await folders.create('other', randomUUID(), null, '景色')).name).toBe('景色');
    await expect(folders.get('other', first.folderId)).rejects.toMatchObject({
      code: 'FOLDER_NOT_FOUND',
    });
    await expect(
      folders.create('other', randomUUID(), first.folderId, 'child'),
    ).rejects.toMatchObject({ code: 'FOLDER_NOT_FOUND' });
    const renamed = await folders.rename('owner', first.folderId, '0', '山景');
    expect(renamed).toMatchObject({ name: '山景', revision: '1' });
    await expect(folders.rename('owner', first.folderId, '0', 'stale')).rejects.toMatchObject({
      code: 'REVISION_CONFLICT',
    });
    let parent = renamed;
    for (let depth = 3; depth <= 10; depth++) {
      parent = await folders.create('owner', randomUUID(), parent.folderId, `第${depth}层`);
      expect(parent.displayDepth).toBe(depth);
    }
    await expect(
      folders.create('owner', randomUUID(), parent.folderId, '超深'),
    ).rejects.toMatchObject({ code: 'FOLDER_DEPTH_EXCEEDED' });
    await expect(folders.create('owner', randomUUID(), null, 'a/b')).rejects.toMatchObject({
      code: 'FOLDER_NAME_INVALID',
    });
    await pool.query('DROP INDEX mio_personal_items_active_parent');
    await expect(checkPersonalLibrarySchema(pool)).rejects.toThrow(
      'active item parent index required',
    );
    await pool.query(personalLibrarySchemaSQL);
    await pool.query('DROP INDEX mio_personal_folders_active_name');
    await expect(checkPersonalLibrarySchema(pool)).rejects.toThrow(
      'active folder uniqueness required',
    );
  } finally {
    await pool.end();
    await db.close();
  }
});

it('lists visible owned nodes with folders first, duplicate file names and stable mixed pagination', async () => {
  const { pool, folders, close } = await fixture();
  try {
    const zeta = await folders.create('owner', randomUUID(), null, 'zeta');
    const alpha = await folders.create('owner', randomUUID(), null, 'Alpha');
    const nested = await folders.create('owner', randomUUID(), zeta.folderId, 'nested');
    const ready = await asset(pool, 'owner');
    const first = await item(pool, 'owner', null, ready, 'a.mp4');
    const second = await item(pool, 'owner', null, ready, 'a.mp4');
    await item(pool, 'owner', zeta.folderId, ready, 'child.mp4');
    await item(pool, 'other', null, await asset(pool, 'other'), 'foreign.mp4');
    await item(pool, 'owner', null, await asset(pool, 'owner', 'pending'), 'pending.mp4');
    await item(pool, 'owner', null, await asset(pool, 'owner', 'ready', false), 'missing.mp4');
    await item(pool, 'owner', null, await asset(pool, 'other'), 'wrong-owner.mp4');
    const deleted = await item(pool, 'owner', null, ready, 'deleted.mp4');
    await pool.query('UPDATE mio_personal_items SET deleted_at=now() WHERE id=$1', [deleted]);
    const deletedFolder = await folders.create('owner', randomUUID(), null, 'deleted');
    await pool.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
      deletedFolder.folderId,
    ]);
    const full = await folders.listNodes('owner', null, 100);
    expect(full).toMatchObject({ folder: null, breadcrumbs: [], nextCursor: null });
    expect(full.items.map((node) => node.kind)).toEqual(['folder', 'folder', 'file', 'file']);
    expect(full.items.slice(0, 2)).toEqual([
      { kind: 'folder', ...alpha },
      { kind: 'folder', ...zeta },
    ]);
    expect(
      full.items.slice(2).map((node) => 'libraryItemId' in node && node.libraryItemId),
    ).toEqual([first, second].sort());
    expect(full.items[2]).toMatchObject({
      kind: 'file',
      folderId: null,
      assetId: ready,
      name: 'a.mp4',
      contentType: 'video/mp4',
      size: 123,
      revision: '0',
    });
    expect(full.items[2]).not.toHaveProperty('raw_key');
    for (const limit of [1, 2]) {
      const collected = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const result = await folders.listNodes('owner', null, limit, cursor);
        collected.push(...result.items);
        if (result.nextCursor === null) break;
        cursor = result.nextCursor;
      }
      expect(collected).toEqual(full.items);
    }
    const boundary = await folders.listNodes('owner', null, 2);
    expect(
      (await folders.listNodes('owner', null, 2, boundary.nextCursor!)).items.every(
        (node) => node.kind === 'file',
      ),
    ).toBe(true);
    const child = await folders.listNodes('owner', zeta.folderId, 100);
    expect(child).toMatchObject({ folder: zeta, breadcrumbs: [zeta], nextCursor: null });
    expect(child.items.map((node) => node.name)).toEqual(['nested', 'child.mp4']);
    expect(await folders.listNodes('owner', nested.folderId, 50)).toEqual({
      folder: nested,
      breadcrumbs: [zeta, nested],
      items: [],
      nextCursor: null,
    });
    for (const id of [randomUUID(), deletedFolder.folderId, zeta.folderId])
      await expect(
        folders.listNodes(id === zeta.folderId ? 'other' : 'owner', id, 50),
      ).rejects.toMatchObject({ code: 'FOLDER_NOT_FOUND' });
  } finally {
    await close();
  }
});

it('rejects malformed, tampered, foreign and stale cursor anchors for both node kinds', async () => {
  const { pool, folders, close } = await fixture();
  try {
    const first = await folders.create('owner', randomUUID(), null, 'alpha');
    await folders.create('owner', randomUUID(), null, 'beta');
    const folderCursor = (await folders.listNodes('owner', null, 1)).nextCursor!;
    const [body, mac] = folderCursor.split('.') as [string, string];
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    // SHA-256 has unused padding bits in its final base64url character.
    const noncanonical = `${body}.${mac.slice(0, -1)}${alphabet[alphabet.indexOf(mac.at(-1)!) + 1]}`;
    const malformed = [
      '',
      'invalid',
      `${folderCursor}.extra`,
      `${body}.${mac}=`,
      noncanonical,
      `${body}.${mac[0] === 'a' ? 'b' : 'a'}${mac.slice(1)}`,
      'x'.repeat(1025),
      signed([2, 'alpha', first.folderId]),
      signed([0, null, first.folderId]),
      signed([0, 'alpha', 'not-a-uuid']),
      signed([0, 'alpha', first.folderId, 'extra']),
      signed({ rank: 0, name: 'alpha', id: first.folderId }),
      signed([0, 'wrong-name', first.folderId]),
      signed([1, 'alpha', first.folderId]),
      signed([0, 'alpha', randomUUID()]),
    ];
    for (const cursor of malformed)
      await expect(folders.listNodes('owner', null, 1, cursor)).rejects.toMatchObject({
        code: 'CURSOR_INVALID',
      });
    await expect(folders.listNodes('other', null, 1, folderCursor)).rejects.toMatchObject({
      code: 'CURSOR_INVALID',
    });
    await expect(folders.listNodes('owner', first.folderId, 1, folderCursor)).rejects.toMatchObject(
      { code: 'CURSOR_INVALID' },
    );
    await folders.rename('owner', first.folderId, '0', 'renamed');
    await expect(folders.listNodes('owner', null, 1, folderCursor)).rejects.toMatchObject({
      code: 'CURSOR_INVALID',
    });
    const renamedCursor = (await folders.listNodes('owner', null, 1)).nextCursor!;
    const renamedAnchor = JSON.parse(
      Buffer.from(renamedCursor.split('.')[0]!, 'base64url').toString(),
    )[2];
    await pool.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
      renamedAnchor,
    ]);
    await expect(folders.listNodes('owner', null, 1, renamedCursor)).rejects.toMatchObject({
      code: 'CURSOR_INVALID',
    });
    const ready = await asset(pool, 'owner');
    const file = await item(pool, 'owner', first.folderId, ready, 'a.mp4');
    await item(pool, 'owner', first.folderId, ready, 'b.mp4');
    const fileCursor = (await folders.listNodes('owner', first.folderId, 1)).nextCursor!;
    await pool.query('UPDATE mio_personal_items SET folder_id=NULL WHERE id=$1', [file]);
    await expect(folders.listNodes('owner', first.folderId, 1, fileCursor)).rejects.toMatchObject({
      code: 'CURSOR_INVALID',
    });
    await pool.query('UPDATE mio_personal_items SET folder_id=$2 WHERE id=$1', [
      file,
      first.folderId,
    ]);
    await pool.query("UPDATE mio_assets SET state='expired' WHERE id=$1", [ready]);
    await expect(folders.listNodes('owner', first.folderId, 1, fileCursor)).rejects.toMatchObject({
      code: 'CURSOR_INVALID',
    });
  } finally {
    await close();
  }
});

it('round trips cursors for maximum byte names including JSON escaping and Unicode case folding', async () => {
  const { pool, folders, close } = await fixture();
  try {
    for (const name of ['"'.repeat(255), '景'.repeat(85), 'İ'.repeat(127)]) {
      const owner = randomUUID();
      await folders.create(owner, randomUUID(), null, name);
      await item(pool, owner, null, await asset(pool, owner), 'tail.mp4');
      const full = await folders.listNodes(owner, null, 100);
      const first = await folders.listNodes(owner, null, 1);
      expect(first.nextCursor).toEqual(expect.any(String));
      expect(first.nextCursor!.length).toBeLessThanOrEqual(1024);
      const second = await folders.listNodes(owner, null, 1, first.nextCursor!);
      expect([...first.items, ...second.items]).toEqual(full.items);
      expect(second.nextCursor).toBeNull();
    }
  } finally {
    await close();
  }
});

it('returns full owned breadcrumbs and rejects deleted ancestors, cycles and broken depths', async () => {
  const { pool, folders, close } = await fixture();
  try {
    const root = await folders.create('owner', randomUUID(), null, 'root-child');
    let leaf = root;
    for (let depth = 3; depth <= 10; depth++)
      leaf = await folders.create('owner', randomUUID(), leaf.folderId, `level-${depth}`);
    const details = await folders.details('owner', leaf.folderId);
    expect(details.folder).toEqual(leaf);
    expect(details.breadcrumbs).toHaveLength(9);
    expect(details.breadcrumbs.map((folder) => folder.displayDepth)).toEqual([
      2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    expect(details.breadcrumbs[0]).toEqual(root);
    for (const [owner, id] of [
      ['other', leaf.folderId],
      ['owner', randomUUID()],
    ])
      await expect(folders.details(owner!, id!)).rejects.toMatchObject({
        code: 'FOLDER_NOT_FOUND',
      });
    await pool.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
      root.folderId,
    ]);
    await expect(folders.details('owner', leaf.folderId)).rejects.toMatchObject({
      code: 'FOLDER_NOT_FOUND',
    });
    await expect(folders.listNodes('owner', leaf.folderId, 50)).rejects.toMatchObject({
      code: 'FOLDER_NOT_FOUND',
    });
    await pool.query('UPDATE mio_personal_folders SET deleted_at=NULL,parent_id=$2 WHERE id=$1', [
      root.folderId,
      leaf.folderId,
    ]);
    await expect(folders.details('owner', leaf.folderId)).rejects.toMatchObject({
      code: 'FOLDER_NOT_FOUND',
    });
    await pool.query('UPDATE mio_personal_folders SET parent_id=NULL,display_depth=3 WHERE id=$1', [
      root.folderId,
    ]);
    await expect(folders.details('owner', leaf.folderId)).rejects.toMatchObject({
      code: 'FOLDER_NOT_FOUND',
    });
  } finally {
    await close();
  }
});
