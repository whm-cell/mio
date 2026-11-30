import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { personalLibrarySchemaSQL } from '../../src/asset-library/personal-schema.ts';
import { createLibraryDownloads } from '../../src/asset-library/downloads.ts';
import { PersonalFolders } from '../../src/asset-library/personal-folders.ts';
import * as Directories from '../../src/asset-library/personal-folders.ts';
import { recordAssetIntegrities } from '../../src/asset-library/integrity.ts';
import { authDatabase } from '../support/auth-database.ts';

const digest = 'a'.repeat(64);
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
  const folders = new PersonalFolders(pool, 'secret');
  async function original(verified = true, size = 23597725, owner = 'owner') {
    const assetId = randomUUID(),
      historyId = randomUUID(),
      outputId = randomUUID();
    await pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
      VALUES($1,$2,'storage.mp4','video/mp4',$3,$4,$5,'ready',now())`,
      [assetId, owner, size, 'stage/' + assetId, 'raw/' + assetId],
    );
    await pool.query(
      `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id)
      VALUES($1,$2,'test',$3,0,$4)`,
      [outputId, owner, randomUUID(), assetId],
    );
    await pool.query(
      `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,source_snapshot)
      VALUES($1,$2,$3,$4,'video.mp4','video','{}')`,
      [historyId, owner, outputId, assetId],
    );
    if (verified) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await recordAssetIntegrities(client, [
          {
            ownerId: owner,
            assetId,
            objectKey: 'raw/' + assetId,
            contentType: 'video/mp4',
            sizeBytes: size,
            sha256: digest,
          },
        ]);
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    }
    return { assetId, historyId, source: { kind: 'generation_history' as const, historyId } };
  }
  const folder = async (name: string, parent: string | null = null) => {
    const value = await folders.create('owner', randomUUID(), parent, name);
    return {
      id: value.folderId,
      source: { kind: 'personal_folder' as const, folderId: value.folderId },
    };
  };
  const save = async (historyId: string, parent: string | null) => {
    const item = (await folders.save('owner', randomUUID(), parent, [historyId])).items[0]!;
    return {
      id: item.libraryItemId,
      source: { kind: 'personal_library' as const, libraryItemId: item.libraryItemId },
    };
  };
  return { pool, downloads, objects, folders, original, folder, save };
}

it('preserves empty folders, selected roots and independent logical copies, deduplicating only overlaps', async () => {
  const f = await fixture();
  const h = await f.original();
  const root = await f.folder('根');
  const child = await f.folder('子', root.id);
  await f.folder('空', child.id);
  const first = await f.save(h.historyId, child.id);
  const second = await f.save(h.historyId, child.id);
  const sources = [h.source, root.source, child.source, first.source, first.source, second.source];
  const result = await f.downloads.manifest('owner', { sources });
  expect(result).toMatchObject({
    manifestVersion: 1,
    directoryCount: 3,
    fileCount: 3,
    totalBytes: 23597725 * 3,
  });
  expect(result.directories.map((d) => d.path)).toEqual(['根/', '根/子/', '根/子/空/']);
  expect(result.files.filter((file) => file.path.startsWith('根/子/'))).toHaveLength(2);
  expect(result.files.every((file) => file.assetId === h.assetId && file.sha256 === digest)).toBe(
    true,
  );
  expect(new Set(result.files.map((file) => file.path)).size).toBe(3);
  expect(await f.downloads.manifest('owner', { sources: sources.toReversed() })).toEqual(result);
  expect(await f.downloads.manifest('owner', { sources: [root.source, h.source] })).toEqual(result);
  expect(JSON.stringify(result)).not.toMatch(/raw\/|objectKey|owner_id|integrity_key/);
  for (const file of result.files) {
    const renewed = await f.downloads.resolve('owner', file.source);
    expect(renewed).toMatchObject({
      assetId: file.assetId,
      sizeBytes: file.sizeBytes,
      sha256: file.sha256,
    });
  }
  expect(f.objects.head).not.toHaveBeenCalled();
  expect(f.objects.readMedia).not.toHaveBeenCalled();
});

it('supports empty-only manifests and independent history downloads while personal library is disabled', async () => {
  const f = await fixture();
  const empty = await f.folder('empty');
  expect(await f.downloads.manifest('owner', { sources: [empty.source] })).toEqual({
    manifestVersion: 1,
    directories: [{ path: 'empty/', source: empty.source }],
    files: [],
    directoryCount: 1,
    fileCount: 0,
    totalBytes: 0,
  });
  expect(f.objects.downloadTicket).not.toHaveBeenCalled();
  const disabled = await fixture(false);
  const h = await disabled.original();
  expect(await disabled.downloads.manifest('owner', { sources: [h.source] })).toMatchObject({
    fileCount: 1,
    directoryCount: 0,
  });
  await expect(
    disabled.downloads.manifest('owner', { sources: [empty.source] }),
  ).rejects.toMatchObject({ code: 'DOWNLOAD_SOURCE_UNAVAILABLE' });
});

it.each([
  'unready',
  'missing-key',
  'missing-hold',
  'missing-integrity',
  'changed-integrity',
  'foreign-asset',
] as const)(
  'rejects the entire folder when an active descendant has %s, before any signing',
  async (fault) => {
    const f = await fixture();
    const valid = await f.original();
    const invalid = await f.original(fault !== 'missing-integrity');
    const root = await f.folder('root');
    const item = await f.save(invalid.historyId, root.id);
    if (fault === 'unready')
      await f.pool.query("UPDATE mio_assets SET state='pending' WHERE id=$1", [invalid.assetId]);
    if (fault === 'missing-key')
      await f.pool.query('UPDATE mio_assets SET raw_key=NULL WHERE id=$1', [invalid.assetId]);
    if (fault === 'missing-hold')
      await f.pool.query('DELETE FROM mio_library_references WHERE resource_id=$1', [item.id]);
    if (fault === 'changed-integrity')
      await f.pool.query(
        "UPDATE mio_library_asset_integrity SET object_key='different' WHERE asset_id=$1",
        [invalid.assetId],
      );
    if (fault === 'foreign-asset') {
      const other = await f.original(true, 10, 'other');
      await f.pool.query('UPDATE mio_personal_items SET asset_id=$2 WHERE id=$1', [
        item.id,
        other.assetId,
      ]);
    }
    await expect(
      f.downloads.manifest('owner', { sources: [valid.source, root.source] }),
    ).rejects.toMatchObject({
      status: 409,
      code: fault.includes('integrity')
        ? 'DOWNLOAD_INTEGRITY_UNAVAILABLE'
        : 'DOWNLOAD_SOURCE_UNAVAILABLE',
    });
    expect(f.objects.downloadTicket).not.toHaveBeenCalled();
  },
);

it('validates every explicit child even if a selected parent would otherwise absorb it', async () => {
  const f = await fixture();
  const h = await f.original();
  const root = await f.folder('root');
  const child = await f.save(h.historyId, root.id);
  await f.pool.query('UPDATE mio_personal_items SET deleted_at=now() WHERE id=$1', [child.id]);
  await expect(
    f.downloads.manifest('owner', { sources: [root.source, child.source] }),
  ).rejects.toMatchObject({ code: 'DOWNLOAD_SOURCE_UNAVAILABLE' });
  expect(f.objects.downloadTicket).not.toHaveBeenCalled();
  expect(await f.downloads.manifest('owner', { sources: [root.source] })).toMatchObject({
    fileCount: 0,
    directoryCount: 1,
  });
});

it.each(['foreign', 'deleted-ancestor', 'bad-depth', 'cycle'] as const)(
  'rejects selected roots and files with %s ancestry',
  async (fault) => {
    const f = await fixture();
    const h = await f.original();
    const root = await f.folder('root');
    const child = await f.folder('child', root.id);
    const item = await f.save(h.historyId, child.id);
    if (fault === 'deleted-ancestor')
      await f.pool.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [root.id]);
    if (fault === 'bad-depth')
      await f.pool.query('UPDATE mio_personal_folders SET display_depth=4 WHERE id=$1', [child.id]);
    if (fault === 'cycle')
      await f.pool.query('UPDATE mio_personal_folders SET parent_id=$2 WHERE id=$1', [
        root.id,
        child.id,
      ]);
    for (const source of [child.source, item.source])
      await expect(
        f.downloads.manifest(fault === 'foreign' ? 'other' : 'owner', { sources: [source] }),
      ).rejects.toMatchObject({ status: 409, code: 'DOWNLOAD_SOURCE_UNAVAILABLE' });
    expect(f.objects.downloadTicket).not.toHaveBeenCalled();
  },
);

it('does not issue partial tickets when a later explicit history lacks a verified checksum', async () => {
  const f = await fixture();
  const ready = await f.original();
  const legacy = await f.original(false);
  await expect(
    f.downloads.manifest('owner', { sources: [ready.source, legacy.source] }),
  ).rejects.toMatchObject({ status: 409, code: 'DOWNLOAD_INTEGRITY_UNAVAILABLE' });
  expect(f.objects.downloadTicket).not.toHaveBeenCalled();
  expect((await f.downloads.resolve('owner', legacy.source)).sha256).toBeNull();
});

it('accepts exactly 5000 effective nodes with large metadata totals and rejects 5001 without truncation', async () => {
  const f = await fixture();
  const size = 1024 * 1024 * 1024;
  const h = await f.original(true, size);
  const root = await f.folder('root');
  await f.pool.query(
    `INSERT INTO mio_personal_items(id,owner_id,folder_id,name,name_key,asset_id)
    SELECT gen_random_uuid(),'owner',$1,'video '||n,'video '||n,$2 FROM generate_series(1,4999) n`,
    [root.id, h.assetId],
  );
  await f.pool
    .query(`INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
    SELECT gen_random_uuid(),owner_id,asset_id,'personal-library-item',id::text,'source' FROM mio_personal_items`);
  const result = await f.downloads.manifest('owner', { sources: [root.source, root.source] });
  expect(result).toMatchObject({ directoryCount: 1, fileCount: 4999, totalBytes: size * 4999 });
  expect(f.objects.downloadTicket).toHaveBeenCalledTimes(4999);
  f.objects.downloadTicket.mockClear();
  await f.save(h.historyId, root.id);
  await expect(f.downloads.manifest('owner', { sources: [root.source] })).rejects.toMatchObject({
    status: 409,
    code: 'DOWNLOAD_EXPANSION_LIMIT',
  });
  expect(f.objects.downloadTicket).not.toHaveBeenCalled();
  expect(f.objects.head).not.toHaveBeenCalled();
  expect(f.objects.readMedia).not.toHaveBeenCalled();
});

it('counts empty directories toward the 5000-node expansion guard', async () => {
  const f = await fixture();
  const root = await f.folder('root');
  await f.pool.query(
    `INSERT INTO mio_personal_folders(id,owner_id,parent_id,name,name_key,display_depth)
    SELECT gen_random_uuid(),'owner',$1,'empty '||n,'empty '||n,3 FROM generate_series(1,4999) n`,
    [root.id],
  );
  expect(await f.downloads.manifest('owner', { sources: [root.source] })).toMatchObject({
    directoryCount: 5000,
    fileCount: 0,
    totalBytes: 0,
  });
  await f.folder('one extra', root.id);
  await expect(f.downloads.manifest('owner', { sources: [root.source] })).rejects.toMatchObject({
    code: 'DOWNLOAD_EXPANSION_LIMIT',
  });
  expect(f.objects.downloadTicket).not.toHaveBeenCalled();
});

it('expands metadata and verifies ancestry in one repeatable snapshot across concurrent changes', async () => {
  const f = await fixture();
  const h = await f.original();
  const root = await f.folder('before');
  const item = await f.save(h.historyId, root.id);
  const details = Directories.folderDetails;
  let changed = false;
  const spy = vi.spyOn(Directories, 'folderDetails').mockImplementation(async (...args) => {
    if (!changed) {
      changed = true;
      await f.pool.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [root.id]);
      await f.pool.query("UPDATE mio_personal_items SET name='after' WHERE id=$1", [item.id]);
    }
    return details(...args);
  });
  try {
    const result = await f.downloads.manifest('owner', { sources: [root.source, item.source] });
    expect(result.directories.map((d) => d.path)).toEqual(['before/']);
    expect(result.files.map((file) => file.path)).toEqual(['before/video.mp4']);
    expect(changed).toBe(true);
    await expect(f.downloads.manifest('owner', { sources: [root.source] })).rejects.toMatchObject({
      code: 'DOWNLOAD_SOURCE_UNAVAILABLE',
    });
  } finally {
    spy.mockRestore();
  }
});
