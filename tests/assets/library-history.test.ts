import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import {
  createHistoryStore,
  HistoryCursorError,
  listHistory,
} from '../../src/asset-library/history.ts';
import { authDatabase } from '../support/auth-database.ts';

it('paginates by completion time with nulls last and rejects cursors for another owner or filter', async () => {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  try {
    await pool.query(assetSchemaSQL);
    await pool.query(assetLibrarySchemaSQL);
    const asset = randomUUID();
    await pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
      VALUES($1,'owner','x.png','image/png',1,$2,$3,'ready',now())`,
      [asset, `stage/${asset}`, `raw/${asset}`],
    );
    const times = [null, '2026-01-02T00:00:00.000002Z', '2026-01-02T00:00:00.000001Z', null];
    const ids: string[] = [];
    for (const time of times) {
      const output = randomUUID(),
        history = randomUUID();
      ids.push(history);
      await pool.query(
        `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id,completed_at)
        VALUES($1,'owner','image',$2,0,$3,$4)`,
        [output, randomUUID(), asset, time],
      );
      await pool.query(
        `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,completed_at,source_snapshot)
        VALUES($1,'owner',$2,$3,'x.png','image',$4,'{}')`,
        [history, output, asset, time],
      );
    }
    const foreignAsset = randomUUID();
    const badOutput = randomUUID();
    await pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
      VALUES($1,'other','x.png','image/png',1,$2,$3,'ready',now())`,
      [foreignAsset, `stage/${foreignAsset}`, `raw/${foreignAsset}`],
    );
    await pool.query(
      `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id)
      VALUES($1,'owner','image',$2,0,$3)`,
      [badOutput, randomUUID(), foreignAsset],
    );
    await pool.query(
      `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,completed_at,source_snapshot)
      VALUES($1,'owner',$2,$3,'bad.png','image',now(),'{}')`,
      [randomUUID(), badOutput, foreignAsset],
    );
    const opts = { mediaType: 'image' as const, limit: 1 };
    const first = await listHistory(pool, 'test-secret', 'owner', opts, {
      downloadUrl: () => 'https://signed.example/original',
    });
    expect(first.items[0]).toMatchObject({
      original: {
        contentType: 'image/png',
        sizeBytes: 1,
        downloadUrl: 'https://signed.example/original',
      },
      thumbnail: null,
    });
    expect(first.items[0]).not.toHaveProperty('rawKey');
    const degraded = await listHistory(pool, 'test-secret', 'owner', opts, {
      downloadUrl: () => {
        throw new Error('SIGNING_UNAVAILABLE');
      },
    });
    expect(degraded.items[0]).toMatchObject({ original: { downloadUrl: null }, thumbnail: null });
    expect(degraded.items[0]!.historyId).toBe(first.items[0]!.historyId);
    await expect(
      listHistory(pool, 'test-secret', 'other', { ...opts, cursor: first.nextCursor! }),
    ).rejects.toBeInstanceOf(HistoryCursorError);
    await expect(
      listHistory(pool, 'test-secret', 'owner', {
        mediaType: null,
        limit: 1,
        cursor: first.nextCursor!,
      }),
    ).rejects.toBeInstanceOf(HistoryCursorError);
    const seen = [first.items[0]!.historyId];
    let cursor = first.nextCursor;
    while (cursor) {
      const page = await listHistory(pool, 'test-secret', 'owner', { ...opts, cursor });
      seen.push(...page.items.map((item) => item.historyId));
      cursor = page.nextCursor;
    }
    expect(seen).toEqual([ids[1], ids[2], ids[3], ids[0]]);
    await pool.query("UPDATE mio_assets SET raw_key='' WHERE id=$1", [asset]);
    const signer = () => {
      throw new Error('EMPTY_KEY_MUST_NOT_BE_SIGNED');
    };
    expect(
      (await listHistory(pool, 'test-secret', 'owner', opts, { downloadUrl: signer })).items,
    ).toEqual([]);
    const store = await createHistoryStore(database.url, 'test-secret', { downloadUrl: signer });
    try {
      expect((await store.resolve('owner', [asset])).items).toEqual([
        { assetId: asset, available: false },
      ]);
    } finally {
      await store.close();
    }
  } finally {
    await pool.end();
    await database.close();
  }
});
