import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { accountClosureTables } from '../../src/account-deletion/domain-schema.ts';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { addAssetHolders, handoffAssetBootstrap } from '../../src/asset-library/references.ts';
import { releaseDeletedAccountHolds } from '../../src/assets/account-deletion.ts';
import { createMediaAssetGc } from '../../src/assets/gc.ts';
import { assetSchemaSQL, checkAssetSchema } from '../../src/assets/schema.ts';
import { creationFixture as workbenchFixture } from '../creation-sessions/fixture.ts';
import { libraryFixture } from './fixture.ts';

async function creationFixture() {
  const f = await libraryFixture();
  const sessionId = randomUUID();
  const turnId = randomUUID();
  const taskId = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_creation_sessions(id,owner_id,title,last_accepted_at)
      VALUES($1,$2,'作品',now()),(gen_random_uuid(),$3,'其他账号',now())`,
    [sessionId, f.ownerId, f.otherId],
  );
  await f.pool.query(
    `INSERT INTO mio_creation_turns
       (id,session_id,owner_id,sequence,request_id,input_hash,media_type,task_kind,task_id,expected_count,input_snapshot)
      VALUES($1,$2,$3,1,gen_random_uuid(),'one','image','image',$4,1,'{}')`,
    [turnId, sessionId, f.ownerId, taskId],
  );
  return { ...f, sessionId, turnId, taskId, domain: new AccountDomainStore(f.pool) };
}

it('checks the session migration at read-only startup and rejects missing fences, keys and indexes', async () => {
  const f = await creationFixture();
  await f.pool.query('ALTER TABLE mio_creation_turns DROP COLUMN deleted_at');
  await expect(checkAssetSchema(f.pool)).rejects.toThrow('deleted_at');
  await f.pool.query(assetSchemaSQL);
  expect((await f.pool.query('SELECT deleted_at FROM mio_creation_turns')).rows).toEqual([
    { deleted_at: null },
  ]);
  await f.pool.query('ALTER TABLE mio_creation_turns ALTER COLUMN deleted_at TYPE timestamp');
  await expect(checkAssetSchema(f.pool)).rejects.toThrow('incompatible columns');
  await f.pool.query('ALTER TABLE mio_creation_turns ALTER COLUMN deleted_at TYPE timestamptz');
  await f.pool.query(assetSchemaSQL);
  await f.transaction(async (client) => {
    await client.query('SET TRANSACTION READ ONLY');
    await checkAssetSchema(client);
  });
  expect((await f.pool.query('SELECT id FROM mio_creation_turns')).rows).toEqual([
    { id: f.turnId },
  ]);
  await f.pool.query('DROP TRIGGER mio_closed_account_write ON mio_creation_turns');
  await expect(checkAssetSchema(f.pool)).rejects.toThrow('account closure fences');
  await f.pool.query(assetSchemaSQL);
  await f.pool.query('DROP INDEX mio_creation_sessions_page');
  await expect(checkAssetSchema(f.pool)).rejects.toThrow('missing pagination index');
  await f.pool.query(assetSchemaSQL);
  await f.pool.query(
    'ALTER TABLE mio_creation_turns DROP CONSTRAINT mio_creation_turns_owner_id_request_id_key',
  );
  await expect(checkAssetSchema(f.pool)).rejects.toThrow('missing turn identity');
});

it('fences both tables on closure and drains children in batches of 100 before the parent', async () => {
  const f = await creationFixture();
  await f.pool.query(
    `INSERT INTO mio_creation_turns
       (id,session_id,owner_id,sequence,request_id,input_hash,media_type,task_kind,expected_count,input_snapshot)
      SELECT gen_random_uuid(),$1,$2,i,gen_random_uuid(),'audio','audio','audio',1,'{}'
        FROM generate_series(2,101) i`,
    [f.sessionId, f.ownerId],
  );
  await f.domain.closeAccount(f.ownerId, new Date());
  for (const table of ['mio_creation_turns', 'mio_creation_sessions']) {
    expect(accountClosureTables).toContainEqual([table, 'owner_id']);
    await expect(
      f.pool.query(`UPDATE ${table} SET owner_id=owner_id WHERE owner_id=$1`, [f.ownerId]),
    ).rejects.toThrow('ACCOUNT_DELETED');
  }
  expect(await releaseDeletedAccountHolds(f.domain, f.ownerId)).toEqual({
    done: false,
    remaining: 2,
  });
  expect(await releaseDeletedAccountHolds(f.domain, f.ownerId)).toEqual({
    done: true,
    remaining: 0,
  });
  expect((await f.pool.query('SELECT owner_id FROM mio_creation_sessions')).rows).toEqual([
    { owner_id: f.otherId },
  ]);
});

it('restricts turnId to held inputs, signs active outputs only for internal projection and ignores stale holds', async () => {
  const f = await creationFixture();
  const input = await f.asset();
  const output = await f.history({ businessTaskId: f.taskId });
  const unrelated = await f.history({ businessTaskId: f.taskId, producerKind: 'video' });
  const assetIds = [input, output.input.assetId, unrelated.input.assetId];
  const path = '/api/v1/assets/resolve';
  const body = { turnId: f.turnId, assetIds };
  const unavailable = {
    assets: assetIds.map((assetId) => ({ assetId, available: false })),
    materials: [],
  };
  for (const invalid of [
    { turnId: 'bad' },
    { turnId: null },
    { turnIds: [f.turnId] },
    { turn_id: f.turnId },
    { turnId: f.turnId, historyId: output.historyId },
    { turnId: f.turnId, canvasId: randomUUID() },
    { turnId: f.turnId, dramaProjectId: randomUUID() },
  ]) {
    const response = await f.call(path, { assetIds, ...invalid });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
  }
  expect(await (await f.call(path, body)).json()).toEqual(unavailable);
  await f.transaction(async (client) => {
    await addAssetHolders(client, f.ownerId, [
      { type: 'creation_turn_input', id: f.turnId, assetIds: [input] },
    ]);
    await handoffAssetBootstrap(client, f.ownerId, [input], { ownerLocked: true });
  });
  const gc = createMediaAssetGc(f.domain, f.objects, [], true);
  expect(await gc.inspect(f.ownerId, input)).toBeNull();
  const held = await f.call(path, body);
  expect(held.status).toBe(200);
  expect(await held.json()).toMatchObject({
    assets: [
      { assetId: input, available: true, originalUrl: expect.stringContaining(input) },
      ...unavailable.assets.slice(1),
    ],
  });
  expect(await (await f.call(path, body, 'other')).json()).toEqual(unavailable);
  expect(await (await f.call(path, { ...body, turnId: randomUUID() })).json()).toEqual(unavailable);
  const page = () =>
    f.service.resolve(f.actor, { assetIds, materialIds: [], context: null, turnIds: [f.turnId] });
  expect(await page()).toMatchObject({
    assets: [{ available: true }, { available: true }, { available: false }],
  });
  await f.service.deleteHistory(f.actor, {
    requestId: randomUUID(),
    historyIds: [output.historyId],
  });
  expect(await page()).toMatchObject({
    assets: [{ available: true }, { available: false }, { available: false }],
  });
  // Leave the holder behind on purpose to verify both readers consult the owning session.
  await f.pool.query('UPDATE mio_creation_sessions SET deleted_at=now() WHERE id=$1', [
    f.sessionId,
  ]);
  const deleted = await f.call(path, body);
  expect(deleted.status).toBe(200);
  expect(await deleted.json()).toEqual(unavailable);
  expect(await page()).toEqual(unavailable);
  expect(await gc.inspect(f.ownerId, input)).toMatchObject({ assetId: input });
});

it('releases an exclusive input atomically and ignores a stale holder after a turn delete', async () => {
  const f = await workbenchFixture();
  const assetId = await f.uploadResult();
  const parameters = { ...f.videoInput.parameters, mode: 'first_frame', firstFrame: { assetId } };
  const response = await f.call('/turns', {
    kind: 'video.generate',
    requestId: randomUUID(),
    input: { ...f.videoInput, parameters },
  });
  expect(response.status).toBe(202);
  const { turn, session } = await response.json();
  await f.pool.query("UPDATE mio_video_jobs SET state='failed' WHERE id=$1", [turn.taskId]);
  const gc = createMediaAssetGc(new AccountDomainStore(f.pool), f.objects, [], true);
  expect(await gc.inspect(f.ownerId, assetId)).toBeNull();
  const resolve = async () => {
    const r = await f.libraryCall('/api/v1/assets/resolve', {
      assetIds: [assetId],
      turnId: turn.id,
    });
    expect(r.status).toBe(200);
    return (await r.json()).assets;
  };
  const remove = () => f.call('/turns/' + turn.id, {}, 'DELETE');
  await f.pool.query(`
    CREATE FUNCTION interrupt_release() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'holder release interrupted'; END $$;
    CREATE TRIGGER interrupt_release BEFORE DELETE ON mio_asset_holders
      FOR EACH ROW WHEN (OLD.holder_type='creation_turn_input') EXECUTE FUNCTION interrupt_release();`);
  expect((await remove()).status).toBe(503);
  expect((await f.call('/turns/' + turn.id)).status).toBe(200);
  expect(await resolve()).toMatchObject([{ assetId, available: true }]);
  await f.pool.query('DROP TRIGGER interrupt_release ON mio_asset_holders');
  const removed = await remove();
  expect(removed.status).toBe(200);
  const receipt = await removed.json();
  expect(receipt).toEqual({ deleted: true, turnId: turn.id, session });
  const held = () =>
    f.pool.query(
      "SELECT asset_id FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='creation_turn_input' AND holder_id=$2",
      [f.ownerId, turn.id],
    );
  expect((await held()).rows).toEqual([]);
  expect(await resolve()).toEqual([{ assetId, available: false }]);
  // Simulate a stale holder. Neither a retry nor a read should repair it or trust it.
  await f.pool.query(
    "INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id) VALUES ($1,$2,'creation_turn_input',$3)",
    [f.ownerId, assetId, turn.id],
  );
  expect(await (await remove()).json()).toEqual(receipt);
  expect((await held()).rows).toEqual([{ asset_id: assetId }]);
  expect(await resolve()).toEqual([{ assetId, available: false }]);
  expect(await gc.inspect(f.ownerId, assetId)).toMatchObject({ assetId });
});

it('returns the held audio reference filename and byte size only for its own turn', async () => {
  const f = await creationFixture();
  const assetId = await f.asset(f.ownerId, 'audio/mpeg');
  const filename = '海边录音 01.mp3';
  await f.pool.query('UPDATE mio_assets SET filename=$2 WHERE id=$1', [assetId, filename]);
  await f.transaction((client) =>
    addAssetHolders(client, f.ownerId, [
      { type: 'creation_turn_input', id: f.turnId, assetIds: [assetId] },
    ]),
  );
  const resolve = async (turnId: string) =>
    (await f.call('/api/v1/assets/resolve', { assetIds: [assetId], turnId })).json();
  expect(await resolve(f.turnId)).toMatchObject({
    assets: [{ assetId, available: true, filename, contentType: 'audio/mpeg', size: 42 }],
  });
  expect(await resolve(randomUUID())).toEqual({
    assets: [{ assetId, available: false }],
    materials: [],
  });
});

it('upgrades pre-edit rows once and verifies daily uniqueness even with an existing plain session', async () => {
  const f = await creationFixture();
  await f.pool.query(`
    ALTER TABLE mio_creation_sessions DROP COLUMN business_date, DROP COLUMN session_type;
    ALTER TABLE mio_creation_turns DROP COLUMN task_kind;`);
  await f.pool.query(assetSchemaSQL);
  const rows = await f.pool.query(
    `SELECT t.task_kind,s.session_type,s.business_date FROM mio_creation_turns t JOIN mio_creation_sessions s ON s.id=t.session_id`,
  );
  expect(rows.rows).toEqual([{ task_kind: 'image', session_type: 'normal', business_date: null }]);
  const insert = () =>
    f.pool.query(
      `INSERT INTO mio_creation_sessions
    (id,owner_id,title,last_accepted_at,session_type,business_date)
    VALUES(gen_random_uuid(),$1,'作品',now(),'daily_edit',current_date)`,
      [f.ownerId],
    );
  await insert();
  await expect(insert()).rejects.toMatchObject({ code: '23505' });
  await f.pool.query('DROP INDEX mio_creation_sessions_daily');
  await expect(checkAssetSchema(f.pool)).rejects.toThrow('daily session uniqueness');
});
