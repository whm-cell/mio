import { recordAssetIntegrities } from '../../src/asset-library/integrity.ts';
import { createServer } from 'node:http';
import { createDownloadHandler } from '../../src/asset-library/downloads-http.ts';
import * as Directories from '../../src/asset-library/personal-folders.ts';
import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { personalLibrarySchemaSQL } from '../../src/asset-library/personal-schema.ts';
import { PersonalFolders } from '../../src/asset-library/personal-folders.ts';
import { createLibraryDownloads } from '../../src/asset-library/downloads.ts';
import { authDatabase } from '../support/auth-database.ts';

async function fixture(personal = true) {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  const resources: { downloads?: Awaited<ReturnType<typeof createLibraryDownloads>> } = {};
  onTestFinished(async () => {
    await resources.downloads?.close();
    await pool.end();
    await database.close();
  });
  await pool.query(assetSchemaSQL);
  await pool.query(assetLibrarySchemaSQL);
  if (personal) await pool.query(personalLibrarySchemaSQL);
  const objects = {
    downloadTicket: vi.fn((_key: string, filename: string) => ({
      downloadUrl: 'https://private.invalid/' + encodeURIComponent(filename),
      expiresAt: '2026-11-27T10:05:00.000Z',
    })),
    head: vi.fn(() => {
      throw new Error('MUST_NOT_HEAD');
    }),
    readMedia: vi.fn(() => {
      throw new Error('MUST_NOT_READ');
    }),
    copy: vi.fn(() => {
      throw new Error('MUST_NOT_COPY');
    }),
  };
  const url = new URL(database.url);
  url.searchParams.set(
    'options',
    (url.searchParams.get('options') ?? '') + ' -c default_transaction_read_only=on',
  );
  const downloads = (resources.downloads = await createLibraryDownloads(
    url.href,
    objects,
    personal,
  ));
  const original = async (owner = 'owner', contentType = 'video/mp4', label = 'history.mp4') => {
    const assetId = randomUUID(),
      historyId = randomUUID(),
      outputId = randomUUID();
    await pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
      VALUES($1,$2,'storage-uuid.mp4',$3,23597725,$4,$5,'ready',now())`,
      [assetId, owner, contentType, 'stage/' + assetId, 'raw/' + assetId],
    );
    await pool.query(
      `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id)
      VALUES($1,$2,'test',$3,0,$4)`,
      [outputId, owner, randomUUID(), assetId],
    );
    await pool.query(
      `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,source_snapshot)
      VALUES($1,$2,$3,$4,$5,'video','{}')`,
      [historyId, owner, outputId, assetId, label],
    );
    return { assetId, historyId, outputId };
  };
  const snapshot = async () =>
    (
      await pool.query(`SELECT
    (SELECT count(*)::integer FROM mio_assets) AS assets,
    (SELECT count(*)::integer FROM mio_library_history) AS history,
    (SELECT count(*)::integer FROM mio_library_references) AS references`)
    ).rows;
  return {
    pool,
    original,
    downloads,
    objects,
    snapshot,
    folders: new PersonalFolders(pool, 'secret'),
    database,
  };
}

it('signs independent logical histories and copies, uses current names, and only reads the database', async () => {
  const f = await fixture();
  const h = await f.original('owner', 'video/mp4', '历史视频.mp4');
  const folder = await f.folders.create('owner', randomUUID(), null, '目录');
  const first = (await f.folders.save('owner', randomUUID(), folder.folderId, [h.historyId]))
    .items[0]!;
  const second = (await f.folders.save('owner', randomUUID(), folder.folderId, [h.historyId]))
    .items[0]!;
  const renamed = await f.folders.renameItem('owner', first.libraryItemId, '0', '中文副本');
  const before = await f.snapshot();
  const history = await f.downloads.resolve('owner', {
    kind: 'generation_history',
    historyId: h.historyId,
  });
  const personal = await f.downloads.resolve('owner', {
    kind: 'personal_library',
    libraryItemId: first.libraryItemId,
  });
  expect(history).toEqual({
    source: { kind: 'generation_history', historyId: h.historyId },
    assetId: h.assetId,
    filename: '历史视频.mp4',
    contentType: 'video/mp4',
    sizeBytes: 23597725,
    sha256: null,
    downloadUrl: 'https://private.invalid/' + encodeURIComponent('历史视频.mp4'),
    expiresAt: '2026-11-27T10:05:00.000Z',
  });
  expect(personal).toMatchObject({
    source: { kind: 'personal_library', libraryItemId: first.libraryItemId },
    filename: '中文副本.mp4',
    sizeBytes: 23597725,
    assetId: h.assetId,
  });
  expect(f.objects.downloadTicket).toHaveBeenLastCalledWith(
    'raw/' + h.assetId,
    '中文副本.mp4',
    'video/mp4',
  );
  expect(
    (
      await f.downloads.resolve('owner', {
        kind: 'personal_library',
        libraryItemId: second.libraryItemId,
      })
    ).filename,
  ).toBe('历史视频.mp4');
  await f.folders.renameItem('owner', first.libraryItemId, renamed.revision, '第二名字.txt');
  expect((await f.downloads.resolve('owner', personal.source)).filename).toBe('第二名字.mp4');
  await f.pool.query('UPDATE mio_library_history SET deleted_at=now() WHERE id=$1', [h.historyId]);
  await expect(f.downloads.resolve('owner', history.source)).rejects.toMatchObject({
    status: 409,
    code: 'DOWNLOAD_SOURCE_UNAVAILABLE',
  });
  expect((await f.downloads.resolve('owner', personal.source)).filename).toBe('第二名字.mp4');
  expect(await f.snapshot()).toEqual(before);
  expect(f.objects.head).not.toHaveBeenCalled();
  expect(f.objects.readMedia).not.toHaveBeenCalled();
  expect(f.objects.copy).not.toHaveBeenCalled();
  expect(JSON.stringify(history)).not.toContain('raw/');
});

it('never treats arbitrary asset IDs, old URLs, business references or forged fields as logical authority', async () => {
  const f = await fixture();
  const h = await f.original();
  for (const value of [
    null,
    [],
    {},
    { kind: 'asset', assetId: h.assetId },
    { kind: 'business_reference', referenceId: randomUUID() },
    { kind: 'generation_history', historyId: h.historyId, owner: 'owner' },
    { kind: 'generation_history', historyId: h.historyId, sha256: 'a'.repeat(64) },
    { kind: 'generation_history', historyId: h.historyId, assetId: h.assetId },
    { kind: 'generation_history', historyId: h.historyId, downloadUrl: 'https://private.invalid' },
    { kind: 'generation_history', historyId: 'bad' },
    { kind: 'personal_library', libraryItemId: 1 },
  ]) {
    await expect(f.downloads.resolve('owner', value)).rejects.toMatchObject({
      status: 400,
      code: 'BODY_INVALID',
    });
  }
  await expect(
    f.downloads.resolve('other', { kind: 'generation_history', historyId: h.historyId }),
  ).rejects.toMatchObject({ status: 409, code: 'DOWNLOAD_SOURCE_UNAVAILABLE' });
  expect(f.objects.downloadTicket).not.toHaveBeenCalled();
});

it.each([
  'missing',
  'foreign',
  'deleted',
  'unready',
  'raw',
  'empty-raw',
  'asset-owner',
  'output-asset',
])('refuses an unavailable history (%s) without issuing a ticket', async (fault) => {
  const f = await fixture();
  const h = await f.original();
  if (fault === 'deleted')
    await f.pool.query('UPDATE mio_library_history SET deleted_at=now() WHERE id=$1', [
      h.historyId,
    ]);
  if (fault === 'unready')
    await f.pool.query("UPDATE mio_assets SET state='pending' WHERE id=$1", [h.assetId]);
  if (fault === 'raw')
    await f.pool.query('UPDATE mio_assets SET raw_key=NULL WHERE id=$1', [h.assetId]);
  if (fault === 'empty-raw')
    await f.pool.query("UPDATE mio_assets SET raw_key='' WHERE id=$1", [h.assetId]);
  if (fault === 'asset-owner')
    await f.pool.query("UPDATE mio_assets SET owner_id='other' WHERE id=$1", [h.assetId]);
  if (fault === 'output-owner')
    await f.pool.query("UPDATE mio_library_outputs SET owner_id='other' WHERE id=$1", [h.outputId]);
  if (fault === 'output-asset') {
    const other = await f.original();
    await f.pool.query('UPDATE mio_library_outputs SET asset_id=$2 WHERE id=$1', [
      h.outputId,
      other.assetId,
    ]);
  }
  await expect(
    f.downloads.resolve(fault === 'foreign' ? 'other' : 'owner', {
      kind: 'generation_history',
      historyId: fault === 'missing' ? randomUUID() : h.historyId,
    }),
  ).rejects.toMatchObject({ status: 409, code: 'DOWNLOAD_SOURCE_UNAVAILABLE' });
  expect(f.objects.downloadTicket).not.toHaveBeenCalled();
});

it.each([
  'missing-hold',
  'wrong-hold',
  'deleted-file',
  'deleted-parent',
  'wrong-depth',
  'cycle',
  'foreign',
  'unready',
  'raw',
  'empty-raw',
])(
  'requires a real personal position, original, and complete visible ancestry (%s)',
  async (fault) => {
    const f = await fixture();
    const h = await f.original();
    const root = await f.folders.create('owner', randomUUID(), null, '父');
    const child = await f.folders.create('owner', randomUUID(), root.folderId, '子');
    const file = (await f.folders.save('owner', randomUUID(), child.folderId, [h.historyId]))
      .items[0]!;
    if (fault === 'missing-hold')
      await f.pool.query('DELETE FROM mio_library_references WHERE resource_id=$1', [
        file.libraryItemId,
      ]);
    if (fault === 'wrong-hold') {
      const other = await f.original();
      await f.pool.query('UPDATE mio_library_references SET asset_id=$2 WHERE resource_id=$1', [
        file.libraryItemId,
        other.assetId,
      ]);
    }
    if (fault === 'deleted-file')
      await f.pool.query('UPDATE mio_personal_items SET deleted_at=now() WHERE id=$1', [
        file.libraryItemId,
      ]);
    if (fault === 'deleted-parent')
      await f.pool.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
        root.folderId,
      ]);
    if (fault === 'wrong-depth')
      await f.pool.query('UPDATE mio_personal_folders SET display_depth=4 WHERE id=$1', [
        child.folderId,
      ]);
    if (fault === 'cycle')
      await f.pool.query('UPDATE mio_personal_folders SET parent_id=$2 WHERE id=$1', [
        root.folderId,
        child.folderId,
      ]);
    if (fault === 'unready')
      await f.pool.query("UPDATE mio_assets SET state='pending' WHERE id=$1", [h.assetId]);
    if (fault === 'raw')
      await f.pool.query('UPDATE mio_assets SET raw_key=NULL WHERE id=$1', [h.assetId]);
    if (fault === 'empty-raw')
      await f.pool.query("UPDATE mio_assets SET raw_key='' WHERE id=$1", [h.assetId]);
    await expect(
      f.downloads.resolve(fault === 'foreign' ? 'other' : 'owner', {
        kind: 'personal_library',
        libraryItemId: file.libraryItemId,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'DOWNLOAD_SOURCE_UNAVAILABLE' });
    expect(f.objects.downloadTicket).not.toHaveBeenCalled();
  },
);

it('works for root personal files and product depth ten, with source schemas enforced only when enabled', async () => {
  const f = await fixture();
  const h = await f.original();
  let parent: string | null = null;
  for (let i = 2; i <= 10; i++)
    parent = (await f.folders.create('owner', randomUUID(), parent, '层' + i)).folderId;
  for (const folder of [null, parent]) {
    const file = (await f.folders.save('owner', randomUUID(), folder, [h.historyId])).items[0]!;
    expect(
      (
        await f.downloads.resolve('owner', {
          kind: 'personal_library',
          libraryItemId: file.libraryItemId,
        })
      ).assetId,
    ).toBe(h.assetId);
  }
  const disabled = await fixture(false);
  const item = await disabled.original();
  expect(
    (
      await disabled.downloads.resolve('owner', {
        kind: 'generation_history',
        historyId: item.historyId,
      })
    ).assetId,
  ).toBe(item.assetId);
  await expect(
    disabled.downloads.resolve('owner', { kind: 'personal_library', libraryItemId: randomUUID() }),
  ).rejects.toMatchObject({ code: 'DOWNLOAD_SOURCE_UNAVAILABLE' });
});

it.each([
  ['image/png', '照片.exe', '照片.png'],
  ['image/jpeg', '照片.JPEG', '照片.jpeg'],
  ['video/mp4', '  ../CON.exe  ', '_CON.mp4'],
  ['audio/mpeg', '音频', '音频.mp3'],
  ['video/webm', 'movie.mp4', 'movie.webm'],
  ['audio/wav', 'NUL', '_NUL.wav'],
  ['image/webp', '... ', '文件.webp'],
  ['video/mp4', 'unsafe\r\n"/\\:*?<>|name.jpg', 'unsafe___________name.mp4'],
])('uses a safe logical filename with the registered %s suffix', async (mime, label, expected) => {
  const f = await fixture();
  const h = await f.original('owner', mime, label);
  expect(
    (await f.downloads.resolve('owner', { kind: 'generation_history', historyId: h.historyId }))
      .filename,
  ).toBe(expected);
});

it('bounds Unicode filenames by complete UTF8 codepoints and refuses unknown MIME', async () => {
  const f = await fixture();
  const h = await f.original('owner', 'video/mp4', '😀'.repeat(200) + '.png');
  const item = await f.downloads.resolve('owner', {
    kind: 'generation_history',
    historyId: h.historyId,
  });
  expect(item.filename).toBe('😀'.repeat(62) + '.mp4');
  expect(Buffer.byteLength(item.filename)).toBeLessThanOrEqual(255);
  await f.pool.query("UPDATE mio_assets SET content_type='application/octet-stream' WHERE id=$1", [
    h.assetId,
  ]);
  await expect(f.downloads.resolve('owner', item.source)).rejects.toMatchObject({
    code: 'DOWNLOAD_SOURCE_UNAVAILABLE',
  });
});

it('cannot rewrite an output owner away from its history due to the composite foreign key', async () => {
  const f = await fixture();
  const h = await f.original();
  await expect(
    f.pool.query("UPDATE mio_library_outputs SET owner_id='other' WHERE id=$1", [h.outputId]),
  ).rejects.toMatchObject({ code: '23503' });
  expect(
    (await f.downloads.resolve('owner', { kind: 'generation_history', historyId: h.historyId }))
      .assetId,
  ).toBe(h.assetId);
});

it('reads the file and ancestor path from the same snapshot when another transaction hides its folder', async () => {
  const f = await fixture();
  const h = await f.original();
  const folder = await f.folders.create('owner', randomUUID(), null, 'original');
  const file = (await f.folders.save('owner', randomUUID(), folder.folderId, [h.historyId]))
    .items[0]!;
  const original = Directories.folderDetails;
  let changed = false;
  const spy = vi.spyOn(Directories, 'folderDetails').mockImplementation(async (...args) => {
    if (!changed) {
      changed = true;
      await f.pool.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
        folder.folderId,
      ]);
      await f.pool.query("UPDATE mio_personal_items SET name='new name' WHERE id=$1", [
        file.libraryItemId,
      ]);
    }
    return original(...args);
  });
  try {
    const source = { kind: 'personal_library', libraryItemId: file.libraryItemId };
    expect((await f.downloads.resolve('owner', source)).filename).toBe('history.mp4');
    expect(changed).toBe(true);
    await expect(f.downloads.resolve('owner', source)).rejects.toMatchObject({
      code: 'DOWNLOAD_SOURCE_UNAVAILABLE',
    });
  } finally {
    spy.mockRestore();
  }
});

it('never falls back to a guessed URL or expiry when signing is unavailable', async () => {
  const f = await fixture();
  const h = await f.original();
  const unavailable = await createLibraryDownloads(f.database.url, {}, true);
  try {
    await expect(
      unavailable.resolve('owner', { kind: 'generation_history', historyId: h.historyId }),
    ).rejects.toMatchObject({ status: 503, code: 'DOWNLOAD_UNAVAILABLE' });
  } finally {
    await unavailable.close();
  }
});

it('returns HTTP 503 on a borrowed download connection loss and recovers on explicit retry', async () => {
  const f = await fixture();
  const h = await f.original();
  const before = await f.snapshot();
  const source = { kind: 'generation_history', historyId: h.historyId };
  const origin = 'http://download.test';
  const server = createServer(
    createDownloadHandler(f.downloads, async () => ({ userId: 'owner', sessionId: 'session' }), [
      origin,
    ]),
  );
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((done, fail) =>
      server.close((error) => (error ? fail(error) : done())),
    );
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('LISTENER');
  const request = () =>
    fetch('http://127.0.0.1:' + address.port + '/api/v1/downloads/resolve', {
      method: 'POST',
      headers: { cookie: 'session=owner', origin, 'content-type': 'application/json' },
      body: JSON.stringify({ source }),
    });
  const blocker = await f.pool.connect();
  await blocker.query('BEGIN');
  const blockerPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
    .rows[0]!.pid;
  await blocker.query('LOCK TABLE mio_library_history IN ACCESS EXCLUSIVE MODE');
  const pending = request();
  try {
    let downloadPid: number | undefined;
    await vi.waitFor(
      async () => {
        const blocked = await f.pool.query<{ pid: number }>(
          "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND application_name=$2 AND query LIKE 'SELECT h.id AS logical_id,h.display_name%'",
          [blockerPid, f.database.applicationName],
        );
        expect(blocked.rows).toHaveLength(1);
        downloadPid = blocked.rows[0]!.pid;
      },
      { timeout: 4000 },
    );
    expect(
      (await f.pool.query('SELECT pg_terminate_backend($1) AS terminated', [downloadPid])).rows,
    ).toEqual([{ terminated: true }]);
    const response = await pending;
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const body = await response.text();
    expect(JSON.parse(body)).toMatchObject({ error: { code: 'DOWNLOAD_UNAVAILABLE' } });
    expect(body).not.toMatch(/postgres|raw\//);
    expect(f.objects.downloadTicket).not.toHaveBeenCalled();
    await blocker.query('COMMIT');
    expect(await f.snapshot()).toEqual(before);
    const retried = await request();
    expect(retried.status).toBe(200);
    expect(await retried.json()).toMatchObject({ source, assetId: h.assetId });
    expect(f.objects.downloadTicket).toHaveBeenCalledTimes(1);
    expect(await f.snapshot()).toEqual(before);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await pending;
  }
});

it('returns measured integrity for history and independent copies without reading or writing media', async () => {
  const f = await fixture();
  const h = await f.original();
  const data = Buffer.from('verified download source');
  const sha256 = createHash('sha256').update(data).digest('hex');
  await f.pool.query('UPDATE mio_assets SET size_bytes=$2 WHERE id=$1', [h.assetId, data.length]);
  const copies = await f.folders.save('owner', randomUUID(), null, [h.historyId]);
  const entry = {
    ownerId: 'owner',
    assetId: h.assetId,
    objectKey: 'raw/' + h.assetId,
    contentType: 'video/mp4',
    sizeBytes: data.length,
    sha256,
  };
  const client = await f.pool.connect();
  try {
    await client.query('BEGIN');
    await recordAssetIntegrities(client, [entry]);
    await client.query('COMMIT');
  } finally {
    client.release();
  }
  const before = (await f.pool.query('SELECT * FROM mio_library_asset_integrity')).rows;
  const history = await f.downloads.resolve('owner', {
    kind: 'generation_history',
    historyId: h.historyId,
  });
  expect(history.sha256).toBe(sha256);
  await f.pool.query('UPDATE mio_library_history SET deleted_at=now() WHERE id=$1', [h.historyId]);
  const personal = await f.downloads.resolve('owner', {
    kind: 'personal_library',
    libraryItemId: copies.items[0]!.libraryItemId,
  });
  expect(personal.sha256).toBe(sha256);
  expect((await f.pool.query('SELECT * FROM mio_library_asset_integrity')).rows).toEqual(before);
  expect(f.objects.head).not.toHaveBeenCalled();
  expect(f.objects.readMedia).not.toHaveBeenCalled();
});

it.each(['owner_id', 'object_key', 'content_type', 'size_bytes'] as const)(
  'refuses a mismatched stored integrity snapshot before signing (%s)',
  async (field) => {
    const f = await fixture();
    const h = await f.original();
    await f.pool.query(
      'INSERT INTO mio_library_asset_integrity(asset_id,owner_id,object_key,content_type,size_bytes,sha256) VALUES($1,$2,$3,$4,$5,$6)',
      [h.assetId, 'owner', 'raw/' + h.assetId, 'video/mp4', 23597725, 'a'.repeat(64)],
    );
    const updates = {
      owner_id: "UPDATE mio_library_asset_integrity SET owner_id='other'",
      object_key: "UPDATE mio_library_asset_integrity SET object_key='raw/other'",
      content_type: "UPDATE mio_library_asset_integrity SET content_type='audio/mpeg'",
      size_bytes: 'UPDATE mio_library_asset_integrity SET size_bytes=1',
    };
    await f.pool.query(updates[field]);
    await expect(
      f.downloads.resolve('owner', { kind: 'generation_history', historyId: h.historyId }),
    ).rejects.toMatchObject({ status: 409, code: 'DOWNLOAD_SOURCE_UNAVAILABLE' });
    expect(f.objects.downloadTicket).not.toHaveBeenCalled();
  },
);
