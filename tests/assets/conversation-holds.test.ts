import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { createHistoryStore } from '../../src/asset-library/history.ts';
import { authDatabase } from '../support/auth-database.ts';

it('atomically binds conversation positions, replays idempotently, and rolls back unauthorized inputs', async () => {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  let store: Awaited<ReturnType<typeof createHistoryStore>> | undefined;
  try {
    await pool.query(assetSchemaSQL);
    await pool.query(assetLibrarySchemaSQL);
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    for (const [index, id] of ids.entries())
      await pool.query(
        "INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at) VALUES($1,$2,'x.png','image/png',1,$3,$4,'ready',now())",
        [id, index === 2 ? 'other' : 'owner', `stage/${id}`, `raw/${id}`],
      );
    store = await createHistoryStore(database.url, 'secret', { downloadUrl: () => 'signed' });
    const conversationId = randomUUID();
    const resourceId = JSON.stringify([conversationId, 'request', 'digest']);
    const hold = () =>
      store!.holdConversationInputs('owner', conversationId, 'request', 'digest', [
        ids[1]!,
        ids[0]!,
      ]);
    await Promise.all([hold(), hold()]);
    const rows = await pool.query(
      "SELECT asset_id,position_key FROM mio_library_references WHERE consumer_kind='conversation-image' AND resource_id=$1 ORDER BY position_key",
      [resourceId],
    );
    expect(rows.rows).toEqual([
      { asset_id: ids[1], position_key: 'input:0' },
      { asset_id: ids[0], position_key: 'input:1' },
    ]);
    await expect(
      store.holdConversationInputs('owner', conversationId, 'other', 'digest', [ids[0]!, ids[2]!]),
    ).rejects.toThrow();
    expect(
      (
        await pool.query('SELECT 1 FROM mio_library_references WHERE resource_id=$1', [
          JSON.stringify([conversationId, 'other', 'digest']),
        ])
      ).rowCount,
    ).toBe(0);
    await store.holdConversationInputs('owner', conversationId, 'request', 'different-digest', [
      ids[0]!,
    ]);
    expect(
      (
        await pool.query(
          "SELECT 1 FROM mio_library_references WHERE consumer_kind='conversation-image'",
        )
      ).rowCount,
    ).toBe(3);
    await pool.query(
      "UPDATE mio_assets SET filename='output.mp4',content_type='video/mp4' WHERE id=$1",
      [ids[1]],
    );
    const card = () =>
      store!.holdConversationInputs('owner', conversationId, 'request', 'tool:result:call-1', [
        ids[1]!,
        ids[0]!,
        ids[1]!,
      ]);
    await Promise.all([card(), card()]);
    const cardRows = await pool.query(
      'SELECT asset_id,position_key FROM mio_library_references WHERE resource_id=$1 ORDER BY position_key',
      [JSON.stringify([conversationId, 'request', 'tool:result:call-1'])],
    );
    expect(cardRows.rows).toEqual([
      { asset_id: ids[1], position_key: 'input:0' },
      { asset_id: ids[0], position_key: 'input:1' },
      { asset_id: ids[1], position_key: 'input:2' },
    ]);
    expect((await store.resolve('owner', [ids[0]!, ids[1]!])).items).toEqual([
      { assetId: ids[0], available: false },
      { assetId: ids[1], available: false },
    ]);
  } finally {
    await store?.close();
    await pool.end();
    await database.close();
  }
});

it.each(['owner', 'state', 'raw', 'conflict'] as const)(
  'rolls back an earlier committed-in-transaction position when the later %s check fails',
  async (failure) => {
    const database = await authDatabase();
    const pool = new Pool({ connectionString: database.url });
    let store: Awaited<ReturnType<typeof createHistoryStore>> | undefined;
    const ids = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
    const conversationId = randomUUID();
    const resource = JSON.stringify([conversationId, 'turn', 'tool:result:call']);
    try {
      await pool.query(assetSchemaSQL);
      await pool.query(assetLibrarySchemaSQL);
      for (const [index, id] of ids.entries())
        await pool.query(
          "INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at) VALUES($1,$2,'out.mp4','video/mp4',1,$3,$4,$5,now())",
          [
            id,
            index === 1 && failure === 'owner' ? 'other' : 'owner',
            'stage/' + id,
            index === 1 && failure === 'raw' ? null : 'raw/' + id,
            index === 1 && failure === 'state' ? 'pending' : 'ready',
          ],
        );
      if (failure === 'conflict')
        await pool.query(
          "INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key) VALUES($1,'owner',$2,'conversation-image',$3,'input:1')",
          [randomUUID(), ids[0], resource],
        );
      await pool.query(`CREATE SEQUENCE attempted_first_position;
        CREATE FUNCTION observe_first_position() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.position_key='input:0' THEN PERFORM nextval('attempted_first_position'); END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER observe_first BEFORE INSERT ON mio_library_references
          FOR EACH ROW EXECUTE FUNCTION observe_first_position()`);
      store = await createHistoryStore(database.url, 'secret', { downloadUrl: () => 'signed' });
      await expect(
        store.holdConversationInputs('owner', conversationId, 'turn', 'tool:result:call', ids),
      ).rejects.toThrow();
      expect((await pool.query('SELECT is_called FROM attempted_first_position')).rows).toEqual([
        { is_called: true },
      ]);
      expect(
        (
          await pool.query(
            'SELECT asset_id,position_key FROM mio_library_references WHERE resource_id=$1',
            [resource],
          )
        ).rows,
      ).toEqual(failure === 'conflict' ? [{ asset_id: ids[0], position_key: 'input:1' }] : []);
    } finally {
      await store?.close();
      await pool.end();
      await database.close();
    }
  },
);
