import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL, checkAssetLibrarySchema } from '../../src/asset-library/schema.ts';
import { authDatabase } from '../support/auth-database.ts';
import { createHistoryStore } from '../../src/asset-library/history.ts';

it('migrates repeatedly and enforces library, deletion and recycle identities', async () => {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  try {
    await pool.query(assetSchemaSQL);
    await pool.query(assetLibrarySchemaSQL);
    await pool.query(assetLibrarySchemaSQL);
    await checkAssetLibrarySchema(pool);
    const asset = randomUUID();
    const output = randomUUID();
    const job = randomUUID();
    await pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,state,expires_at)
       VALUES($1,'owner','image.png','image/png',1,$2,'pending',now())`,
      [asset, `staging/${asset}`],
    );
    await pool.query(
      `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id)
       VALUES($1,'owner','image',$2,0,$3)`,
      [output, job, asset],
    );
    await expect(
      pool.query(
        `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id)
         VALUES($1,'owner','image',$2,0,$3)`,
        [randomUUID(), job, asset],
      ),
    ).rejects.toMatchObject({ code: '23505' });
    const insertHistory = `INSERT INTO mio_library_history
      (id,owner_id,output_id,asset_id,display_name,media_type,source_snapshot)
      VALUES($1,$2,$3,$4,'image.png','image','{}')`;
    await expect(
      pool.query(insertHistory, [randomUUID(), 'other', output, asset]),
    ).rejects.toMatchObject({
      code: '23503',
    });
    const history = randomUUID();
    await pool.query(insertHistory, [history, 'owner', output, asset]);
    await expect(
      pool.query(insertHistory, [randomUUID(), 'owner', output, asset]),
    ).rejects.toMatchObject({
      code: '23505',
    });
    const insertReference = `INSERT INTO mio_library_references
      (id,owner_id,asset_id,consumer_kind,resource_id,position_key)
      VALUES($1,'owner',$2,'canvas','canvas-1','node-1')`;
    await pool.query(insertReference, [randomUUID(), asset]);
    await expect(pool.query(insertReference, [randomUUID(), asset])).rejects.toMatchObject({
      code: '23505',
    });

    const otherAsset = randomUUID();
    const otherOutput = randomUUID();
    const otherHistory = randomUUID();
    await pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,state,expires_at)
       VALUES($1,'other','other.png','image/png',1,$2,'pending',now())`,
      [otherAsset, `staging/${otherAsset}`],
    );
    await pool.query(
      `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id)
       VALUES($1,'other','image',$2,0,$3)`,
      [otherOutput, randomUUID(), otherAsset],
    );
    await pool.query(insertHistory, [otherHistory, 'other', otherOutput, otherAsset]);

    const requestId = randomUUID();
    const requestInput = {
      inputHash: 'a'.repeat(64),
      body: JSON.stringify({ requestId, items: [] }),
    };
    const insertDeletionRequest = `INSERT INTO mio_library_deletion_requests
      (owner_id,request_id,input_hash,response_body,deleted_at,expires_at)
      VALUES('owner',$1,$2,$3,now(),now()+interval '30 days')`;
    await pool.query(insertDeletionRequest, [requestId, requestInput.inputHash, requestInput.body]);
    await expect(
      pool.query(insertDeletionRequest, [requestId, requestInput.inputHash, requestInput.body]),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      pool.query(
        `INSERT INTO mio_library_deletion_requests
         (owner_id,request_id,input_hash,response_body,deleted_at,expires_at)
         VALUES('owner',$1,'not-a-sha256','{}',now(),now()+interval '30 days')`,
        [randomUUID()],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      pool.query(
        `INSERT INTO mio_library_deletion_requests
         (owner_id,request_id,input_hash,response_body,deleted_at,expires_at)
         VALUES('owner',$1,$2,'{}',now(),now()+interval '29 days')`,
        [randomUUID(), 'b'.repeat(64)],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    const batch = randomUUID();
    const insertBatch = `INSERT INTO mio_library_recycle_batches
      (id,owner_id,history_id,state,deleted_at,expires_at)
      VALUES($1,$2,$3,'open',now(),now()+interval '30 days')`;
    await pool.query(insertBatch, [batch, 'owner', history]);
    await expect(pool.query(insertBatch, [randomUUID(), 'owner', history])).rejects.toMatchObject({
      code: '23505',
    });
    await expect(
      pool.query(
        `INSERT INTO mio_library_recycle_batches
         (id,owner_id,history_id,state,deleted_at,expires_at)
         VALUES($1,'other',$2,'closed',now(),now()+interval '30 days')`,
        [randomUUID(), otherHistory],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      pool.query(
        `INSERT INTO mio_library_recycle_batches
         (id,owner_id,history_id,state,deleted_at,expires_at)
         VALUES($1,'other',$2,'open',now(),now()+interval '29 days')`,
        [randomUUID(), otherHistory],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      pool.query(
        `INSERT INTO mio_library_recycle_batches
         (id,owner_id,history_id,state,deleted_at,expires_at)
         VALUES($1,'owner',$2,'open',now(),now()+interval '30 days')`,
        [randomUUID(), otherHistory],
      ),
    ).rejects.toMatchObject({ code: '23503' });

    const insertItem = `INSERT INTO mio_library_recycle_batch_items
      (id,batch_id,owner_id,history_id,ordinal) VALUES($1,$2,$3,$4,$5)`;
    await pool.query(insertItem, [randomUUID(), batch, 'owner', history, 0]);
    await expect(
      pool.query(insertItem, [randomUUID(), batch, 'owner', history, 1]),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      pool.query(insertItem, [randomUUID(), batch, 'owner', history, 0]),
    ).rejects.toMatchObject({ code: '23505' });
    const otherBatch = randomUUID();
    await pool.query(insertBatch, [otherBatch, 'other', otherHistory]);
    await expect(
      pool.query(insertItem, [randomUUID(), otherBatch, 'owner', otherHistory, 2]),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      pool.query(insertItem, [randomUUID(), otherBatch, 'other', history, 3]),
    ).rejects.toMatchObject({ code: '23503' });
  } finally {
    await pool.end();
    await database.close();
  }
});

it('upgrades an open-only history recycle schema without changing old rows and preserves restored state on rerun', async () => {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  try {
    await pool.query(assetSchemaSQL);
    await pool.query(assetLibrarySchemaSQL);
    // Recreate the exact old recycle extension boundary in this isolated fixture.
    await pool.query(`DROP TABLE mio_library_restore_requests;
      DROP INDEX mio_library_recycle_batches_owner_page;
      ALTER TABLE mio_library_recycle_batches DROP CONSTRAINT mio_library_recycle_batches_state_check;
      ALTER TABLE mio_library_recycle_batches DROP COLUMN restored_at;
      ALTER TABLE mio_library_recycle_batches ADD CONSTRAINT mio_library_recycle_batches_state_check CHECK(state='open')`);
    const asset = randomUUID(),
      output = randomUUID(),
      history = randomUUID(),
      batch = randomUUID();
    await pool.query(
      "INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at) VALUES($1,'owner','old.png','image/png',1,'old-stage','old-key','ready',now())",
      [asset],
    );
    await pool.query(
      "INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id) VALUES($1,'owner','fixture',$2,0,$3)",
      [output, randomUUID(), asset],
    );
    await pool.query(
      "INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,source_snapshot,deleted_at) VALUES($1,'owner',$2,$3,'旧历史','image','{}',now())",
      [history, output, asset],
    );
    await pool.query(
      "INSERT INTO mio_library_recycle_batches(id,owner_id,history_id,state,deleted_at,expires_at) SELECT $1,'owner',id,'open',deleted_at,deleted_at+interval '30 days' FROM mio_library_history WHERE id=$2",
      [batch, history],
    );
    const before = (
      await pool.query(
        'SELECT id,owner_id,history_id,state,deleted_at,expires_at FROM mio_library_recycle_batches',
      )
    ).rows;
    await expect(checkAssetLibrarySchema(pool)).rejects.toThrow();
    await pool.query(assetLibrarySchemaSQL);
    await checkAssetLibrarySchema(pool);
    expect(
      (
        await pool.query(
          'SELECT id,owner_id,history_id,state,deleted_at,expires_at FROM mio_library_recycle_batches',
        )
      ).rows,
    ).toEqual(before);
    expect((await pool.query('SELECT restored_at FROM mio_library_recycle_batches')).rows).toEqual([
      { restored_at: null },
    ]);
    await expect(
      pool.query("UPDATE mio_library_recycle_batches SET state='restored' WHERE id=$1", [batch]),
    ).rejects.toMatchObject({ code: '23514' });
    await pool.query(
      "UPDATE mio_library_recycle_batches SET state='restored',restored_at=clock_timestamp() WHERE id=$1",
      [batch],
    );
    const restored = (await pool.query('SELECT * FROM mio_library_recycle_batches')).rows;
    await pool.query(assetLibrarySchemaSQL);
    await checkAssetLibrarySchema(pool);
    expect((await pool.query('SELECT * FROM mio_library_recycle_batches')).rows).toEqual(restored);
    await expect(
      pool.query("UPDATE mio_library_recycle_batches SET state='open' WHERE id=$1", [batch]),
    ).rejects.toMatchObject({ code: '23514' });
    expect((await pool.query('SELECT * FROM mio_library_restore_requests')).rows).toEqual([]);
    expect(
      (
        await pool.query(
          "SELECT indexdef FROM pg_indexes WHERE schemaname=current_schema() AND indexname='mio_library_recycle_batches_owner_page'",
        )
      ).rows[0]!.indexdef,
    ).toContain('(owner_id, deleted_at DESC, id DESC)');
  } finally {
    await pool.end();
    await database.close();
  }
});

it('uses the exact database instant for remaining days even when expiry differs within one millisecond', async () => {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  let history: Awaited<ReturnType<typeof createHistoryStore>> | undefined;
  try {
    await pool.query(assetSchemaSQL);
    await pool.query(assetLibrarySchemaSQL);
    const schema = (await pool.query('SELECT current_schema() AS name')).rows[0]!.name as string;
    await pool.query(`CREATE FUNCTION clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE
      AS $$ SELECT '2026-01-31T00:00:00.123456Z'::timestamptz $$`);
    const url = new URL(database.url);
    url.searchParams.set(
      'options',
      (url.searchParams.get('options') ?? '') + ' -c search_path=' + schema + ',pg_catalog',
    );
    const asset = randomUUID(),
      output = randomUUID(),
      id = randomUUID(),
      batch = randomUUID();
    await pool.query(
      "INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at) VALUES($1,'owner','micro.png','image/png',1,'stage','raw','ready',now())",
      [asset],
    );
    await pool.query(
      "INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id) VALUES($1,'owner','fixture',$2,0,$3)",
      [output, randomUUID(), asset],
    );
    await pool.query(
      "INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,source_snapshot,deleted_at) VALUES($1,'owner',$2,$3,'micro','image','{}','2026-01-31T00:00:00.123400Z'::timestamptz-interval '30 days')",
      [id, output, asset],
    );
    await pool.query(
      "INSERT INTO mio_library_recycle_batches(id,owner_id,history_id,state,deleted_at,expires_at) SELECT $1,owner_id,id,'open',deleted_at,deleted_at+interval '30 days' FROM mio_library_history WHERE id=$2",
      [batch, id],
    );
    history = await createHistoryStore(url.href, 'microsecond-fixture-secret', {
      downloadUrl: () => 'unused',
    });
    const page = await history.listRecycle('owner', { limit: 20 });
    expect(page.items).toHaveLength(1);
    expect(page.asOf).toBe('2026-01-31T00:00:00.123Z');
    // Expired 56 microseconds before the actual clock, not after a rounded millisecond.
    expect(page.items[0]!.remainingDays).toBe(0);
  } finally {
    await history?.close();
    await pool.end();
    await database.close();
  }
});
