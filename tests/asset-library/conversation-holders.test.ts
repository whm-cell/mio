import { randomUUID } from 'node:crypto';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { createMediaAssetGc } from '../../src/assets/gc.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { AttachmentId } from '@deepseek-ai/dsh-attachment';
import { SessionId } from '@deepseek-ai/dsh-session';
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { ConversationEngine } from '../../src/conversations/contracts.ts';
import { conversationSchemaSQL } from '../../src/conversations/schema.ts';
import { createConversationService } from '../../src/conversations/service.ts';
import { createConversationStore } from '../../src/conversations/store.ts';
import { StorageAccounting } from '../../src/assets/storage-store.ts';
import { defaultStoragePolicy } from '../../src/assets/storage.ts';
import { handoffAssetBootstrap } from '../../src/asset-library/references.ts';
import { createDshConversationEngine } from '../../src/dsh/conversations.ts';
import * as mixedPersistence from '../../src/dsh/mixed-session-persistence.ts';
import { kernelRuntime, modelOptions, ScriptedModel } from '../support/kernel-runtime.ts';
import { libraryFixture } from './fixture.ts';

async function conversationFixture(protect = false) {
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
    protect
      ? {
          strict: (owner, id, assetIds) =>
            storage.protectHolder(owner, { type: 'conversation', id, assetIds }),
          available: (owner, id, assetIds) =>
            storage.protectAvailableConversationAssets(owner, id, assetIds),
        }
      : undefined,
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

it('reconciles 100 conversations from one owner-scoped sample query and preserves each GC reference', async () => {
  const f = await conversationFixture(true);
  const ids = Array.from({ length: 100 }, () => randomUUID()).sort();
  const samples = [await f.asset(f.ownerId, 'audio/wav'), await f.asset(f.ownerId, 'audio/wav')];
  const native = await f.asset();
  for (const id of ids) f.nativeAssets.set(id, [native]);
  await f.pool.query(
    `INSERT INTO mio_conversations(id,owner_id,dsh_session_id,state)
     SELECT id,$1,id::text,'ready' FROM unnest($2::uuid[]) AS input(id)`,
    [f.ownerId, ids],
  );
  await f.pool.query(
    `INSERT INTO mio_conversation_requests(conversation_id,request_id,digest,status,audio_context)
     SELECT id,'sample','fixture','completed',jsonb_build_object('sample',jsonb_build_object('assetId',asset))
     FROM unnest($1::uuid[],$2::text[]) AS input(id,asset)`,
    [ids.slice(0, 2), samples],
  );
  const batch = vi.spyOn(f.store, 'storageAudioSamples');
  await f.storage.reconcileOwner(f.ownerId, [
    { type: 'conversation', read: (owner) => f.service.storageHolders(owner) },
  ]);
  expect(batch).toHaveBeenCalledExactlyOnceWith(f.ownerId, ids);
  expect(f.retainedAssetIds).toHaveBeenCalledTimes(100);
  const expected = ids.map((id, index) => ({
    type: 'conversation',
    id,
    assetIds: [native, ...samples.slice(index, index + 1)],
  }));
  expect(await f.service.storageHolders(f.ownerId, 'gc')).toEqual(expected);
  expect(batch).toHaveBeenCalledTimes(2);
  expect(await f.holders(ids[0]!)).toEqual([native, samples[0]!].sort());
  expect(await f.holders(ids[1]!)).toEqual([native, samples[1]!].sort());
  expect(await f.holders(ids[2]!)).toEqual([native]);
  expect(await f.store.storageAudioSamples(f.otherId, ids)).toEqual(new Map());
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

it('reconciles ready conversations and avatars after restart while preserving an unmaterialized fork reservation', async () => {
  const f = await libraryFixture();
  await f.pool.query(conversationSchemaSQL);
  const storage = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  const root = await mkdtemp(join(tmpdir(), 'mio-fork-holder-restart-'));
  const startRuntime = () =>
    kernelRuntime(root, new ScriptedModel([]), (ctx) =>
      ctx.plugin(mixedPersistence, {
        legacyRoot: join(root, 'sessions'),
        compressedRoot: join(root, 'sessions-zstd'),
      }),
    );
  let ctx = await startRuntime();
  let store = await createConversationStore(f.database.url);
  let engine = createDshConversationEngine(ctx, { databaseURL: f.database.url, ...modelOptions });
  const sync = (owner: string, id: string, read: () => Promise<string[]>) =>
    storage.replaceHolder(owner, async () => ({
      type: 'conversation',
      id,
      assetIds: await read(),
    }));
  let service = createConversationService(
    store,
    engine,
    undefined,
    undefined,
    undefined,
    undefined,
    sync,
  );
  try {
    const sourceAsset = await f.asset();
    const retained = await f.asset();
    const avatar = await f.asset();
    const stale = await f.asset();
    const source = await service.create(f.actor);
    const empty = await service.create(f.actor);
    const sourceNative = (await store.owned(f.actor, source.id)).dsh_session_id;
    const handle = await ctx.mioKernel.resume(sourceNative, modelOptions);
    try {
      const session = handle.agent.session;
      session.append('turn/start', { turn: 1 });
      session.append('step/start', { turn: 1, step: 1 });
      session.append(
        'user/message',
        createUserMessage({
          source: { kind: 'user' },
          content: [
            {
              type: 'image',
              attachment: {
                attachmentId: AttachmentId(
                  `mio-v1:${sourceAsset}:${'a'.repeat(64)}:${'b'.repeat(64)}:${'c'.repeat(64)}`,
                ),
                mediaType: 'image/png',
                width: 2,
                height: 2,
                bytes: 10,
              },
            },
          ],
        }),
        { surfaceOp: 'append' },
      );
      session.append('step/end', { turn: 1, step: 1 });
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
      await ctx.mioKernel.flush(session);
    } finally {
      await handle.dispose();
    }
    const requestId = randomUUID();
    const reservation = await store.reserveFork(f.actor, source.id, requestId, undefined, (id) =>
      engine.resolveForkBoundary!(id),
    );
    const targetNative = (await store.owned(f.actor, reservation.targetId)).dsh_session_id;
    await expect(ctx.mioKernel.readPersistedHistory(targetNative)).rejects.toBeInstanceOf(
      SessionPersistenceNotFoundError,
    );
    await storage.replaceHolder(f.ownerId, {
      type: 'conversation',
      id: reservation.targetId,
      assetIds: [retained],
    });
    await storage.replaceHolder(f.ownerId, {
      type: 'conversation',
      id: empty.id,
      assetIds: [stale],
    });

    await service.close();
    await ctx.fiber.dispose();
    ctx = await startRuntime();
    store = await createConversationStore(f.database.url);
    engine = createDshConversationEngine(ctx, { databaseURL: f.database.url, ...modelOptions });
    service = createConversationService(
      store,
      engine,
      undefined,
      undefined,
      undefined,
      undefined,
      sync,
    );
    expect((await store.owned(f.actor, reservation.targetId)).state).toBe('creating');
    expect(await ctx.sessionPersistence.stat(SessionId(targetNative))).toBeUndefined();
    expect(await service.storageHolders(f.ownerId)).toContainEqual({
      type: 'conversation',
      id: reservation.targetId,
      assetIds: null,
    });
    const sources = [
      { type: 'avatar', read: async () => [{ type: 'avatar', id: f.ownerId, assetIds: [avatar] }] },
      { type: 'conversation', read: (owner: string) => service.storageHolders(owner) },
    ];
    await storage.reconcileOwner(f.ownerId, sources);
    const saved = async () =>
      (
        await f.pool.query(
          "SELECT holder_type,holder_id,asset_id FROM mio_asset_holders WHERE owner_id=$1 AND holder_type<>'asset' ORDER BY holder_type,holder_id,asset_id",
          [f.ownerId],
        )
      ).rows;
    expect(await saved()).toEqual(
      expect.arrayContaining([
        { holder_type: 'avatar', holder_id: f.ownerId, asset_id: avatar },
        { holder_type: 'conversation', holder_id: source.id, asset_id: sourceAsset },
        { holder_type: 'conversation', holder_id: reservation.targetId, asset_id: retained },
      ]),
    );
    expect((await saved()).some((row) => row.holder_id === empty.id)).toBe(false);

    const realRead = engine.retainedAssetIds!;
    const read = vi.spyOn(engine, 'retainedAssetIds');
    read.mockImplementation(async (id) => {
      if (id === targetNative) throw new Error('native log unreadable');
      return realRead(id);
    });
    const before = await saved();
    const changedAvatar = await f.asset();
    sources[0]!.read = async () => [{ type: 'avatar', id: f.ownerId, assetIds: [changedAvatar] }];
    await expect(storage.reconcileOwner(f.ownerId, sources)).rejects.toThrow(
      'native log unreadable',
    );
    expect(await saved()).toEqual(before);
    read.mockImplementation(async (id) => {
      if (id === sourceNative) return null;
      return realRead(id);
    });
    await expect(storage.reconcileOwner(f.ownerId, sources)).rejects.toThrow(
      'CONVERSATION_STORAGE_UNAVAILABLE',
    );
    expect(await saved()).toEqual(before);
    read.mockRestore();

    const fork = await service.fork(f.actor, source.id, requestId);
    expect(fork).toMatchObject({
      created: true,
      conversation: { id: reservation.targetId, state: 'ready' },
    });
    expect((await saved()).filter((row) => row.holder_id === reservation.targetId)).toEqual([
      { holder_type: 'conversation', holder_id: reservation.targetId, asset_id: sourceAsset },
    ]);
    await storage.reconcileOwner(f.ownerId, sources);
    expect(await saved()).toContainEqual({
      holder_type: 'avatar',
      holder_id: f.ownerId,
      asset_id: changedAvatar,
    });
  } finally {
    await service.close();
    await ctx.fiber.dispose();
    await rm(root, { recursive: true, force: true });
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

it('collects unrelated media during a running text request while preserving persisted and prospective holds', async () => {
  const f = await conversationFixture(true);
  const conversation = await f.service.create(f.actor);
  const nativeId = (await f.store.owned(f.actor, conversation.id)).dsh_session_id;
  const [stored, prospective, unrelated] = await Promise.all([f.asset(), f.asset(), f.asset()]);
  f.nativeAssets.set(nativeId, [stored]);
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const requestId = randomUUID();
  vi.spyOn(f.engine, 'run').mockImplementation(async (_native, _request, _text, durable) => {
    await durable();
    entered.resolve();
    await finish.promise;
    return 'completed';
  });
  const keys = new Set(
    (await f.pool.query<{ raw_key: string }>('SELECT raw_key FROM mio_assets')).rows.map(
      ({ raw_key }) => raw_key,
    ),
  );
  const objects = {
    ...f.objects,
    hasPendingWrites: () => false,
    head: async (key: string) => {
      if (!keys.has(key)) throw Object.assign(new Error('absent'), { statusCode: 404 });
      return { size: 42, etag: 'known' };
    },
    delete: async (key: string) => {
      keys.delete(key);
    },
  };
  const gc = createMediaAssetGc(
    new AccountDomainStore(f.pool),
    objects,
    [{ type: 'conversation', read: (owner, purpose) => f.service.storageHolders(owner, purpose) }],
    true,
  );
  await f.service.send(f.actor, conversation.id, requestId, '纯文字请求');
  try {
    await entered.promise;
    expect((await f.service.request(f.actor, conversation.id, requestId)).status).toBe(
      'input-persisted',
    );
    // The same pre-persistence write used by a successful vision or tool result.
    await f.storage.protectHolder(f.ownerId, {
      type: 'conversation',
      id: conversation.id,
      assetIds: [prospective],
    });
    expect(await f.service.storageHolders(f.ownerId)).toEqual([
      { type: 'conversation', id: conversation.id, assetIds: null },
    ]);
    expect(await f.service.storageHolders(f.ownerId, 'gc')).toEqual([
      { type: 'conversation', id: conversation.id, assetIds: [stored] },
    ]);
    expect(await gc.inspect(f.ownerId, stored)).toBeNull();
    expect(await gc.inspect(f.ownerId, prospective)).toBeNull();

    f.retainedAssetIds.mockRejectedValueOnce(new Error('native history down'));
    await expect(gc.inspect(f.ownerId, unrelated)).rejects.toThrow('native history down');
    expect((await f.pool.query('SELECT 1 FROM mio_asset_gc_objects')).rowCount).toBe(0);
    const claim = await gc.inspect(f.ownerId, unrelated);
    expect(claim?.exactObjectKeys).toHaveLength(1);
    expect(await gc.collect(f.ownerId, AbortSignal.timeout(1000))).toEqual({
      done: true,
      remaining: 0,
    });
    expect(keys.has(claim!.exactObjectKeys[0]!)).toBe(false);
    expect(keys.size).toBe(2);
    expect(await f.holders(conversation.id)).toEqual([prospective]);
  } finally {
    finish.resolve();
  }
});
