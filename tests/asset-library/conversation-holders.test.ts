import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { ConversationEngine } from '../../src/conversations/contracts.ts';
import { conversationSchemaSQL } from '../../src/conversations/schema.ts';
import { createConversationService } from '../../src/conversations/service.ts';
import { createConversationStore } from '../../src/conversations/store.ts';
import { StorageAccounting } from '../../src/assets/storage-store.ts';
import { defaultStoragePolicy } from '../../src/assets/storage.ts';
import { handoffAssetBootstrap } from '../../src/asset-library/references.ts';
import { libraryFixture } from './fixture.ts';

async function conversationFixture() {
  const f = await libraryFixture();
  await f.pool.query(conversationSchemaSQL);
  const store = await createConversationStore(f.database.url);
  const storage = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  const nativeAssets = new Map<string, string[]>();
  const retainedAssetIds = vi.fn(async (id: string) => [...(nativeAssets.get(id) ?? [])]);
  const engine: ConversationEngine = {
    available: true,
    create: async (id) => {
      nativeAssets.set(id, []);
    },
    rename: async (_id, title) => title,
    history: async (_id, after) => ({ items: [], nextAfterSeq: after, hasMore: false }),
    resolveForkBoundary: async () => 7,
    fork: vi.fn(async (source, target) => {
      nativeAssets.set(target, [...nativeAssets.get(source)!]);
    }),
    retainedAssetIds,
    run: async (_id, _requestId, _text, durable) => {
      await durable();
      return 'completed';
    },
    cancel: async () => {},
    close: async () => {},
  };
  const writes: { id: string; assetIds: string[] }[] = [];
  let beforeRead: (() => Promise<void>) | undefined;
  const sync = vi.fn(async (owner: string, id: string, read: () => Promise<string[]>) => {
    await beforeRead?.();
    await storage.replaceHolder(owner, async () => {
      const assetIds = await read();
      writes.push({ id, assetIds });
      return { type: 'conversation', id, assetIds };
    });
  });
  const service = createConversationService(
    store,
    engine,
    undefined,
    undefined,
    undefined,
    undefined,
    sync,
  );
  onTestFinished(() => service.close());
  const holders = async (id: string) =>
    (
      await f.pool.query<{ asset_id: string }>(
        `SELECT asset_id FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='conversation'
          AND holder_id=$2 ORDER BY asset_id`,
        [f.ownerId, id],
      )
    ).rows.map((row) => row.asset_id);
  async function send(id: string) {
    const requestId = randomUUID();
    await service.send(f.actor, id, requestId, 'fixture input');
    await vi.waitFor(async () => {
      expect((await service.request(f.actor, id, requestId)).status).toBe('completed');
      expect(writes.filter((write) => write.id === id)).toHaveLength(2);
    });
  }
  return {
    ...f,
    libraryService: f.service,
    store,
    storage,
    service,
    engine,
    nativeAssets,
    retainedAssetIds,
    sync,
    writes,
    holders,
    send,
    beforeRead: (read: () => Promise<void>) => {
      beforeRead = read;
    },
  };
}

it('keeps visual and media-tool assets after history deletion, holds forks before ready, and releases each archive immediately', async () => {
  const f = await conversationFixture();
  const records = await Promise.all([
    f.history(),
    f.history(),
    f.history({
      producerKind: 'video',
      mediaType: 'video',
      assetId: await f.asset(f.ownerId, 'video/mp4'),
    }),
    f.history({
      producerKind: 'audio_tts',
      mediaType: 'audio',
      assetId: await f.asset(f.ownerId, 'audio/mpeg'),
    }),
  ]);
  const ids = records.map((row) => row.input.assetId!);
  const conversation = await f.service.create(f.actor);
  const nativeId = (await f.store.owned(f.actor, conversation.id)).dsh_session_id;
  f.nativeAssets.set(nativeId, ids);
  await f.send(conversation.id);
  expect(new Set(await f.holders(conversation.id))).toEqual(new Set(ids));
  expect(f.writes.map((write) => new Set(write.assetIds))).toEqual([new Set(ids), new Set(ids)]);
  await f.transaction((client) => handoffAssetBootstrap(client, f.ownerId, ids));

  const deletion = await f.libraryService.deleteHistory(f.actor, {
    requestId: randomUUID(),
    historyIds: records.map((row) => row.historyId),
  });
  expect(deletion.items).toHaveLength(4);
  expect(new Set(await f.holders(conversation.id))).toEqual(new Set(ids));
  expect(
    (await f.pool.query("SELECT asset_id FROM mio_asset_holders WHERE holder_type='history'")).rows,
  ).toEqual([]);
  // Represent the terminal recycle mutation, as in history.test.ts: only conversation holds remain.
  await f.transaction(async (client) => {
    await client.query(
      "UPDATE mio_asset_history SET state='purged',asset_id=NULL WHERE id=ANY($1::uuid[])",
      [records.map((record) => record.historyId)],
    );
    await client.query(
      "DELETE FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='recycle_batch'",
      [f.ownerId],
    );
    await client.query("UPDATE mio_recycle_batches SET state='purged' WHERE owner_id=$1", [
      f.ownerId,
    ]);
  });
  expect(
    (
      await f.pool.query('SELECT DISTINCT holder_type FROM mio_asset_holders WHERE owner_id=$1', [
        f.ownerId,
      ])
    ).rows,
  ).toEqual([{ holder_type: 'conversation' }]);
  expect(
    (
      await f.pool.query(
        'SELECT used_bytes,object_count FROM mio_storage_usage WHERE owner_id=$1',
        [f.ownerId],
      )
    ).rows,
  ).toEqual([{ used_bytes: '168', object_count: '4' }]);
  expect(
    (
      await f.pool.query(
        `SELECT a.id FROM mio_assets a WHERE a.id=ANY($1::uuid[]) AND NOT EXISTS(
          SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=a.owner_id AND h.asset_id=a.id)`,
        [ids],
      )
    ).rows,
  ).toEqual([]);

  const forkId = randomUUID();
  let forkStateDuringSync: string | undefined;
  f.beforeRead(async () => {
    forkStateDuringSync = (
      await f.pool.query<{ state: string }>(
        'SELECT state FROM mio_conversations WHERE fork_request_id=$1',
        [forkId],
      )
    ).rows[0]?.state;
  });
  const fork = await f.service.fork(f.actor, conversation.id, forkId);
  expect(forkStateDuringSync).toBe('creating');
  expect(fork.created).toBe(true);
  expect(new Set(await f.holders(fork.conversation.id))).toEqual(new Set(ids));
  expect(await f.service.fork(f.actor, conversation.id, forkId)).toMatchObject({ created: false });
  expect(f.engine.fork).toHaveBeenCalledTimes(1);

  await f.service.archive(f.actor, conversation.id);
  expect(await f.holders(conversation.id)).toEqual([]);
  expect(new Set(await f.holders(fork.conversation.id))).toEqual(new Set(ids));
  expect(await f.service.storageHolders(f.ownerId)).toEqual([
    { type: 'conversation', id: fork.conversation.id, assetIds: ids },
  ]);
  await f.service.archive(f.actor, fork.conversation.id);
  expect(await f.holders(fork.conversation.id)).toEqual([]);
  expect(await f.service.storageHolders(f.ownerId)).toEqual([]);
  expect(
    (await f.pool.query('SELECT holder_type FROM mio_asset_holders WHERE owner_id=$1', [f.ownerId]))
      .rows,
  ).toEqual([]);
  expect(
    (
      await f.pool.query(
        'SELECT used_bytes,object_count FROM mio_storage_usage WHERE owner_id=$1',
        [f.ownerId],
      )
    ).rows,
  ).toEqual([{ used_bytes: '0', object_count: '0' }]);
});

it('merges exact persisted frozen audio samples into request and background holds, excluding another owner', async () => {
  const f = await conversationFixture();
  const conversation = await f.service.create(f.actor);
  const row = await f.store.owned(f.actor, conversation.id);
  const nativeAsset = await f.asset();
  const sample = await f.asset(f.ownerId, 'audio/wav');
  const unrelated = await f.asset();
  await f.pool.query(
    `INSERT INTO mio_conversation_requests(conversation_id,request_id,digest,status,audio_context)
      VALUES($1,'sample-a','sample','completed',$2),($1,'sample-b','sample','completed',$2),
        ($1,'unrelated','unrelated','completed',$3)`,
    [
      conversation.id,
      JSON.stringify({ sample: { assetId: sample, authorized: true } }),
      JSON.stringify({ nested: { assetId: unrelated }, text: unrelated }),
    ],
  );
  expect(await f.store.storageAudioSampleIds(f.otherId, conversation.id)).toEqual([]);
  f.nativeAssets.set(row.dsh_session_id, [nativeAsset, nativeAsset]);
  await f.send(conversation.id);
  expect(new Set(await f.holders(conversation.id))).toEqual(new Set([nativeAsset, sample]));
  expect(await f.service.storageHolders(f.ownerId)).toEqual([
    { type: 'conversation', id: conversation.id, assetIds: [nativeAsset, sample] },
  ]);
  const reads = f.retainedAssetIds.mock.calls.length;
  await f.service.archive(f.actor, conversation.id);
  expect(await f.store.storageAudioSampleIds(f.ownerId, conversation.id)).toEqual([]);
  expect(await f.service.storageHolders(f.ownerId)).toEqual([]);
  expect(f.retainedAssetIds).toHaveBeenCalledTimes(reads);
  expect(await f.holders(conversation.id)).toEqual([]);
});

it('keeps GETs read-only and rejects a foreign owner without holder writes', async () => {
  const f = await conversationFixture();
  const conversation = await f.service.create(f.actor);
  const row = await f.store.owned(f.actor, conversation.id);
  f.nativeAssets.set(row.dsh_session_id, [await f.asset()]);
  await f.send(conversation.id);
  f.sync.mockClear();
  const before = await f.holders(conversation.id);
  await f.service.history(f.actor, conversation.id, -1, 100);
  await f.service.list(f.actor, undefined, 20);
  await expect(
    f.service.archive({ userId: f.otherId, sessionId: randomUUID() }, conversation.id),
  ).rejects.toMatchObject({
    status: 404,
    code: 'CONVERSATION_NOT_FOUND',
  });
  expect(f.sync).not.toHaveBeenCalled();
  expect(await f.holders(conversation.id)).toEqual(before);
});

it('rechecks archive in the trusted callback and does not recreate holds from a delayed terminal synchronization', async () => {
  const f = await conversationFixture();
  const conversation = await f.service.create(f.actor);
  const row = await f.store.owned(f.actor, conversation.id);
  const assetId = await f.asset();
  f.nativeAssets.set(row.dsh_session_id, [assetId]);
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  f.beforeRead(async () => {
    if (++calls !== 2) return;
    reached.resolve();
    await release.promise;
  });
  await f.service.send(f.actor, conversation.id, 'archive-race', 'fixture input');
  try {
    await reached.promise;
    expect(await f.holders(conversation.id)).toEqual([assetId]);
    await f.service.archive(f.actor, conversation.id);
    release.resolve();
    await vi.waitFor(() => expect(f.writes).toHaveLength(3));
    expect(f.writes.map((write) => write.assetIds)).toEqual([[assetId], [], []]);
    expect(await f.holders(conversation.id)).toEqual([]);
    expect(await f.service.storageHolders(f.ownerId)).toEqual([]);
  } finally {
    release.resolve();
  }
});

it('propagates fork and archive holder failures and recovers through their existing idempotent retries', async () => {
  const f = await conversationFixture();
  const conversation = await f.service.create(f.actor);
  const row = await f.store.owned(f.actor, conversation.id);
  const assetId = await f.asset();
  f.nativeAssets.set(row.dsh_session_id, [assetId]);
  await f.send(conversation.id);
  f.sync.mockRejectedValueOnce(new Error('accounting temporarily unavailable'));
  const requestId = randomUUID();
  await expect(f.service.fork(f.actor, conversation.id, requestId)).rejects.toMatchObject({
    code: 'CONVERSATION_UNKNOWN',
  });
  const target = (
    await f.pool.query<{ id: string; state: string }>(
      'SELECT id,state FROM mio_conversations WHERE fork_request_id=$1',
      [requestId],
    )
  ).rows[0]!;
  expect(target.state).toBe('creating');
  expect(await f.holders(target.id)).toEqual([]);
  const retried = await f.service.fork(f.actor, conversation.id, requestId);
  expect(retried).toMatchObject({ created: true, conversation: { id: target.id, state: 'ready' } });
  expect(await f.holders(target.id)).toEqual([assetId]);

  f.sync.mockRejectedValueOnce(new Error('accounting temporarily unavailable'));
  await expect(f.service.archive(f.actor, target.id)).rejects.toThrow(
    'accounting temporarily unavailable',
  );
  expect(await f.holders(target.id)).toEqual([assetId]);
  const firstArchive = (await f.store.owned(f.actor, target.id)).archived_at;
  expect(firstArchive).not.toBeNull();
  await expect(f.service.archive(f.actor, target.id)).resolves.toMatchObject({
    archivedAt: firstArchive!.toISOString(),
  });
  expect(await f.holders(target.id)).toEqual([]);
});
