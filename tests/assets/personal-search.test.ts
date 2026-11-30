import { createHmac, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import {
  checkPersonalLibrarySchema,
  personalLibrarySchemaSQL,
} from '../../src/asset-library/personal-schema.ts';
import { PersonalFolders } from '../../src/asset-library/personal-folders.ts';
import { authDatabase } from '../support/auth-database.ts';

async function fixture() {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.url });
  await pool.query(assetSchemaSQL);
  await pool.query(assetLibrarySchemaSQL);
  await pool.query(personalLibrarySchemaSQL);
  const store = new PersonalFolders(pool, 'test-secret');
  const assetId = randomUUID();
  await pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
    VALUES($1,'owner','仅原件夜景.mp4','video/mp4',123,$2,$3,'ready',now())`,
    [assetId, `staging/${assetId}`, `raw/${assetId}`],
  );
  return {
    pool,
    store,
    assetId,
    folder: (name: string, parent: string | null = null, owner = 'owner') =>
      store.create(owner, randomUUID(), parent, name),
    async file(name: string, folderId: string | null = null, owner = 'owner', asset = assetId) {
      const id = randomUUID();
      await pool.query(
        `INSERT INTO mio_personal_items(id,owner_id,folder_id,asset_id,name,name_key)
        VALUES($1,$2,$3,$4,$5,$6)`,
        [id, owner, folderId, asset, name, name.toLowerCase()],
      );
      return id;
    },
    async close() {
      await pool.end();
      await db.close();
    },
  };
}

it('searches only personal file names across the whole space with full stable directory paths', async () => {
  const f = await fixture();
  try {
    const parent = await f.folder('夜景目录');
    const child = await f.folder('影片', parent.folderId);
    const rootFile = await f.file('A夜景.MP4');
    const nestedFile = await f.file('B夜景.MP4', child.folderId);
    await f.file('白天.MP4', parent.folderId);
    const result = await f.store.search('owner', ' 夜景 ', 50);
    expect(result).toMatchObject({
      nextCursor: null,
      items: [
        {
          kind: 'file',
          libraryItemId: rootFile,
          folderId: null,
          assetId: f.assetId,
          name: 'A夜景.MP4',
          contentType: 'video/mp4',
          size: 123,
          revision: '0',
          breadcrumbs: [],
        },
        {
          kind: 'file',
          libraryItemId: nestedFile,
          folderId: child.folderId,
          breadcrumbs: [
            { folderId: parent.folderId, name: '夜景目录' },
            { folderId: child.folderId, name: '影片' },
          ],
        },
      ],
    });
    expect(result.items).toHaveLength(2);
    expect(JSON.stringify(result)).not.toMatch(
      /raw_key|staging_key|source_id|search_tokens|https?:/,
    );
    expect((await f.store.search('owner', 'mP4', 50)).items).toHaveLength(3);
    expect(await f.store.search('owner', '仅原件', 50)).toEqual({ items: [], nextCursor: null });
    expect(await f.store.search('owner', '影片', 50)).toEqual({ items: [], nextCursor: null });
    expect(await f.store.search('other', '夜景', 50)).toEqual({ items: [], nextCursor: null });
    let deepest = child;
    const path = [
      { folderId: parent.folderId, name: parent.name },
      { folderId: child.folderId, name: child.name },
    ];
    for (let depth = 4; depth <= 10; depth++) {
      deepest = await f.folder(`第${depth}层`, deepest.folderId);
      path.push({ folderId: deepest.folderId, name: deepest.name });
    }
    await f.file('层级验证', deepest.folderId);
    expect((await f.store.search('owner', '层级验证', 1)).items[0]!.breadcrumbs).toEqual(path);
  } finally {
    await f.close();
  }
});

it('matches literal Unicode substrings and removes token-set false positives', async () => {
  const f = await fixture();
  try {
    const names = [
      '城市夜景.MP4',
      '夜航.mp4',
      'abXbc.png',
      'abbc.png',
      '100%_done.png',
      '100anythingdone.png',
      '摄影😀🚀.png',
      'İstanbul.PNG',
      'ΨΩ.png',
    ];
    for (const name of names) await f.file(name);
    for (const [q, expected] of [
      ['夜', ['城市夜景.MP4', '夜航.mp4']],
      ['夜景', ['城市夜景.MP4']],
      ['ABC', []],
      ['bbc', ['abbc.png']],
      ['%_', ['100%_done.png']],
      ['😀🚀', ['摄影😀🚀.png']],
      ['😀', ['摄影😀🚀.png']],
      ['İS', ['İstanbul.PNG']],
      ['ψω', ['ΨΩ.png']],
      ["' OR true --", []],
      ['/\\', []],
    ] as [string, string[]][]) {
      expect((await f.store.search('owner', q, 50)).items.map((item) => item.name).sort()).toEqual(
        expected.sort(),
      );
    }
    expect(
      (
        await f.pool.query(`SELECT search_tokens @> mio_personal_search_tokens('abc') AS candidate
      FROM mio_personal_items WHERE name='abXbc.png'`)
      ).rows[0],
    ).toEqual({ candidate: true });
  } finally {
    await f.close();
  }
});

it('filters deleted items, invalid paths, unavailable media and foreign owners before filling pages', async () => {
  const f = await fixture();
  try {
    const bad = await f.folder('隐藏');
    const nested = await f.folder('隐藏后代', bad.folderId);
    await f.file('00夜景', nested.folderId);
    await f.pool.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
      bad.folderId,
    ]);
    const broken = await f.folder('深度损坏');
    await f.file('01夜景', broken.folderId);
    await f.pool.query('UPDATE mio_personal_folders SET display_depth=3 WHERE id=$1', [
      broken.folderId,
    ]);
    const a = await f.folder('环A');
    const b = await f.folder('环B', a.folderId);
    await f.file('02夜景', b.folderId);
    await f.pool.query('UPDATE mio_personal_folders SET parent_id=$2 WHERE id=$1', [
      a.folderId,
      b.folderId,
    ]);
    const deleted = await f.file('03夜景');
    await f.pool.query('UPDATE mio_personal_items SET deleted_at=now() WHERE id=$1', [deleted]);
    for (const [owner, state, raw] of [
      ['other', 'ready', true],
      ['owner', 'pending', true],
      ['owner', 'ready', false],
    ] as const) {
      const asset = randomUUID();
      await f.pool.query(
        `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
        VALUES($1,$2,'夜景.mp4','video/mp4',1,$3,$4,$5,now())`,
        [asset, owner, `staging/${asset}`, raw ? `raw/${asset}` : null, state],
      );
      await f.file('04夜景', null, 'owner', asset);
      if (owner === 'other') await f.file('05夜景', null, 'other', asset);
    }
    const visible = await f.file('06夜景');
    await f.file('07夜景');
    const page = await f.store.search('owner', '夜景', 1);
    expect(page.items.map((item) => item.libraryItemId)).toEqual([visible]);
    expect(page.nextCursor).not.toBeNull();
    const last = await f.store.search('owner', '夜景', 1, page.nextCursor!);
    expect(last.items.map((item) => item.name)).toEqual(['07夜景']);
    expect(last.nextCursor).toBeNull();
  } finally {
    await f.close();
  }
});

it('paginates duplicate file names without merging assets, and binds signed cursors to owner, query and route', async () => {
  const f = await fixture();
  try {
    const folder = await f.folder('目录');
    for (let index = 0; index < 5; index++)
      await f.file('相同夜景.mp4', index % 2 ? folder.folderId : null);
    const full = await f.store.search('owner', '夜景', 100);
    expect(full.items).toHaveLength(5);
    expect(full.items.map((item) => item.libraryItemId)).toEqual(
      full.items.map((item) => item.libraryItemId).sort(),
    );
    const collected = [];
    let cursor: string | undefined;
    for (let index = 0; index < 10; index++) {
      const page = await f.store.search('owner', '夜景', 2, cursor);
      collected.push(...page.items);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(collected).toEqual(full.items);
    const first = await f.store.search('owner', '夜景', 1);
    const next = first.nextCursor!;
    for (const promise of [
      f.store.search('other', '夜景', 1, next),
      f.store.search('owner', '夜', 1, next),
      f.store.listNodes('owner', null, 1, next),
      new PersonalFolders(f.pool, 'wrong-secret').search('owner', '夜景', 1, next),
    ])
      await expect(promise).rejects.toMatchObject({ code: 'CURSOR_INVALID' });
    const nodes = await f.store.listNodes('owner', null, 1);
    await expect(f.store.search('owner', '夜景', 1, nodes.nextCursor!)).rejects.toMatchObject({
      code: 'CURSOR_INVALID',
    });
    const body = Buffer.from(JSON.stringify([1, '相同夜景.mp4', randomUUID()])).toString(
      'base64url',
    );
    const signed = `${body}.${createHmac('sha256', 'test-secret')
      .update(JSON.stringify(['personal-search-v1', 'owner', '夜景', body]))
      .digest('base64url')}`;
    for (const value of ['', 'bad', next + '.', next.replace(/.$/, '!'), 'a'.repeat(1025), signed])
      await expect(f.store.search('owner', '夜景', 1, value)).rejects.toMatchObject({
        code: 'CURSOR_INVALID',
      });
    await f.store.renameItem('owner', first.items[0]!.libraryItemId, '0', '已改名.mp4');
    await expect(f.store.search('owner', '夜景', 1, next)).rejects.toMatchObject({
      code: 'CURSOR_INVALID',
    });
  } finally {
    await f.close();
  }
});

it('keeps casing, UTF-8 query bounds and maximum quoted name cursors consistent', async () => {
  const f = await fixture();
  try {
    const name = '"'.repeat(255);
    await f.file(name);
    await f.file(name);
    const first = await f.store.search('owner', name, 1);
    expect(first.nextCursor!.length).toBeLessThanOrEqual(1024);
    expect((await f.store.search('owner', name, 1, first.nextCursor!)).items).toHaveLength(1);
    await f.file('İ'.repeat(127));
    expect((await f.store.search('owner', 'İ'.repeat(127), 50)).items).toHaveLength(1);
    await f.file('Case');
    await f.file('case');
    const folded = await f.store.search('owner', 'CASE', 1);
    expect((await f.store.search('owner', ' case ', 1, folded.nextCursor!)).items).toHaveLength(1);
    for (const q of ['', '   ', '景'.repeat(86), 'x'.repeat(256), 'a\u0000b', 'a\nb'])
      await expect(f.store.search('owner', q, 50)).rejects.toMatchObject({ code: 'QUERY_INVALID' });
    for (const limit of [0, 101, 1.5, Number.NaN])
      await expect(f.store.search('owner', '夜', limit)).rejects.toMatchObject({
        code: 'QUERY_INVALID',
      });
  } finally {
    await f.close();
  }
});

it('backfills generated tokens additively, rejects missing or wrong indexes and follows rename, move, copy and save', async () => {
  const f = await fixture();
  try {
    const id = await f.file('旧夜景.mp4');
    await f.pool.query(
      'ALTER TABLE mio_personal_items DROP COLUMN search_tokens; DROP FUNCTION mio_personal_search_tokens(text)',
    );
    await expect(checkPersonalLibrarySchema(f.pool)).rejects.toThrow();
    await f.pool.query(personalLibrarySchemaSQL);
    await f.pool.query(personalLibrarySchemaSQL);
    await checkPersonalLibrarySchema(f.pool);
    expect((await f.store.search('owner', '夜景', 50)).items[0]!.libraryItemId).toBe(id);
    const target = await f.folder('移动后');
    await f.store.renameItem('owner', id, '0', '新的白天.mp4');
    expect((await f.store.search('owner', '夜景', 50)).items).toHaveLength(0);
    await f.store.transfer(
      'owner',
      randomUUID(),
      target.folderId,
      [{ kind: 'file', libraryItemId: id, revision: '1' }],
      'move',
    );
    await f.store.transfer(
      'owner',
      randomUUID(),
      null,
      [{ kind: 'file', libraryItemId: id, revision: '2' }],
      'copy',
    );
    const found = await f.store.search('owner', '白天', 50);
    expect(found.items).toHaveLength(2);
    expect(found.items.find((item) => item.libraryItemId === id)?.breadcrumbs).toEqual([
      { folderId: target.folderId, name: '移动后' },
    ]);
    await f.store.rename('owner', target.folderId, '0', '目录改名');
    expect(
      (await f.store.search('owner', '白天', 50)).items.find((item) => item.libraryItemId === id)
        ?.breadcrumbs[0]?.name,
    ).toBe('目录改名');
    const output = randomUUID();
    const history = randomUUID();
    await f.pool.query(
      `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id)
      VALUES($1,'owner','image',$2,0,$3)`,
      [output, randomUUID(), f.assetId],
    );
    await f.pool.query(
      `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,source_snapshot)
      VALUES($1,'owner',$2,$3,'未保存历史夜景.mp4','video','{}')`,
      [history, output, f.assetId],
    );
    await f.pool.query(
      `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
      VALUES($1,'owner',$2,'project-upload',$3,'source')`,
      [randomUUID(), f.assetId, randomUUID()],
    );
    expect((await f.store.search('owner', '未保存', 50)).items).toHaveLength(0);
    const saved = await f.store.save('owner', randomUUID(), target.folderId, [history]);
    expect((await f.store.search('owner', '未保存', 50)).items).toMatchObject([
      {
        libraryItemId: saved.items[0]!.libraryItemId,
        breadcrumbs: [{ folderId: target.folderId, name: '目录改名' }],
      },
    ]);
    await f.pool.query('DROP INDEX mio_personal_items_active_search_tokens');
    await expect(checkPersonalLibrarySchema(f.pool)).rejects.toThrow('active search GIN required');
    await f.pool.query(
      'CREATE INDEX mio_personal_items_active_search_tokens ON mio_personal_items(name_key) WHERE deleted_at IS NULL',
    );
    await expect(checkPersonalLibrarySchema(f.pool)).rejects.toThrow('active search GIN required');
    await f.pool.query('DROP INDEX mio_personal_items_active_search_tokens');
    await f.pool.query(personalLibrarySchemaSQL);
    await checkPersonalLibrarySchema(f.pool);
  } finally {
    await f.close();
  }
});

it('uses the token GIN in actual selective one- and two-character search plans at 30000 files', async () => {
  const f = await fixture();
  try {
    await f.pool.query(
      `INSERT INTO mio_personal_items(id,owner_id,asset_id,name,name_key)
      SELECT gen_random_uuid(),'owner',$1,md5(g::text),md5(g::text) FROM generate_series(1,30000) AS g`,
      [f.assetId],
    );
    await f.file('代表夜景.mp4');
    await f.pool.query('ANALYZE mio_personal_items');
    const spy = vi.spyOn(f.pool, 'query');
    try {
      for (const q of ['夜', '夜景']) {
        spy.mockClear();
        expect((await f.store.search('owner', q, 50)).items).toHaveLength(1);
        const call = spy.mock.calls.find(
          ([sql]) => typeof sql === 'string' && sql.startsWith('WITH results AS'),
        )!;
        const [sql, params] = call as unknown as [string, unknown[]];
        const plan = await f.pool.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + sql, params);
        const value = plan.rows[0]['QUERY PLAN'];
        expect(JSON.stringify(value)).toContain('mio_personal_items_active_search_tokens');
        console.info(
          'personal-search-plan',
          JSON.stringify({
            q,
            files: 30001,
            executionMs: value[0]['Execution Time'],
            plan: value[0].Plan,
          }),
        );
      }
    } finally {
      spy.mockRestore();
    }
  } finally {
    await f.close();
  }
}, 30000);

it('locates an exact duplicate-name ID beyond the first page and reuses the node cursor without writing holds', async () => {
  const f = await fixture();
  try {
    const folder = await f.folder('很多文件');
    const names = Array.from({ length: 80 }, (_, i) => `先前${String(i).padStart(3, '0')}.mp4`);
    for (const name of names) await f.file(name, folder.folderId);
    const a = await f.file('重复文件.mp4', folder.folderId),
      b = await f.file('重复文件.mp4', folder.folderId);
    await f.file('重复文件之后.mp4', folder.folderId);
    const sorted = [a, b].sort(),
      target = sorted[0]!;
    expect(
      (await f.store.listNodes('owner', folder.folderId, 30)).items.some(
        (item) => item.kind === 'file' && item.libraryItemId === target,
      ),
    ).toBe(false);
    const before = (await f.pool.query('SELECT * FROM mio_library_references')).rows;
    const location = await f.store.locate('owner', target, 1);
    expect(location).toMatchObject({
      folder: { folderId: folder.folderId },
      breadcrumbs: [{ folderId: folder.folderId, name: folder.name }],
      locatedItemId: target,
    });
    expect(location.items).toHaveLength(1);
    expect(location.items[0]).toMatchObject({ libraryItemId: target, name: '重复文件.mp4' });
    expect(location.nextCursor).toBeTruthy();
    const after = await f.store.listNodes('owner', folder.folderId, 20, location.nextCursor!);
    expect(after.items[0]).toMatchObject({ libraryItemId: sorted[1] });
    expect(after.items.some((item) => item.kind === 'file' && item.libraryItemId === target)).toBe(
      false,
    );
    expect((await f.pool.query('SELECT * FROM mio_library_references')).rows).toEqual(before);
    expect(JSON.stringify(location)).not.toMatch(/raw_key|staging_key|https?:/);
  } finally {
    await f.close();
  }
});

it('locates current folder and name after search results were renamed and moved, including virtual root', async () => {
  const f = await fixture();
  try {
    const a = await f.folder('原目录'),
      b = await f.folder('当前目录');
    const id = await f.file('原始名称.mp4', a.folderId);
    const found = (await f.store.search('owner', '原始名称', 10)).items[0]!;
    const renamed = await f.store.renameItem('owner', id, found.revision, '新名称.mp4');
    await f.store.transfer(
      'owner',
      randomUUID(),
      b.folderId,
      [{ kind: 'file', libraryItemId: id, revision: renamed.revision }],
      'move',
    );
    const moved = await f.store.locate('owner', id, 30);
    expect(moved.items[0]).toMatchObject({
      libraryItemId: id,
      name: '新名称.mp4',
      folderId: b.folderId,
    });
    expect(moved.breadcrumbs.map((row) => row.name)).toEqual(['当前目录']);
    const file = moved.items[0]!;
    if (file.kind !== 'file') throw new Error('expected file');
    await f.store.transfer(
      'owner',
      randomUUID(),
      null,
      [{ kind: 'file', libraryItemId: id, revision: file.revision }],
      'move',
    );
    expect(await f.store.locate('owner', id, 30)).toMatchObject({
      folder: null,
      breadcrumbs: [],
      locatedItemId: id,
    });
  } finally {
    await f.close();
  }
});

it('rejects foreign, recycled and unavailable location requests and invalid limits', async () => {
  const f = await fixture();
  try {
    const folder = await f.folder('父目录'),
      id = await f.file('本人的.mp4', folder.folderId);
    await expect(f.store.locate('other', id, 30)).rejects.toMatchObject({ code: 'ITEM_NOT_FOUND' });
    await expect(f.store.locate('owner', randomUUID(), 30)).rejects.toMatchObject({
      code: 'ITEM_NOT_FOUND',
    });
    for (const limit of [0, 101, 1.5])
      await expect(f.store.locate('owner', id, limit)).rejects.toMatchObject({
        code: 'QUERY_INVALID',
      });
    await f.pool.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
      folder.folderId,
    ]);
    await expect(f.store.locate('owner', id, 30)).rejects.toMatchObject({
      code: 'FOLDER_NOT_FOUND',
    });
    await f.pool.query('UPDATE mio_personal_folders SET deleted_at=NULL WHERE id=$1', [
      folder.folderId,
    ]);
    await f.pool.query('UPDATE mio_personal_items SET deleted_at=now() WHERE id=$1', [id]);
    await expect(f.store.locate('owner', id, 30)).rejects.toMatchObject({ code: 'ITEM_NOT_FOUND' });
    await f.pool.query('UPDATE mio_personal_items SET deleted_at=NULL WHERE id=$1', [id]);
    await f.pool.query("UPDATE mio_assets SET state='expired' WHERE id=$1", [f.assetId]);
    await expect(f.store.locate('owner', id, 30)).rejects.toMatchObject({ code: 'ITEM_NOT_FOUND' });
  } finally {
    await f.close();
  }
});
