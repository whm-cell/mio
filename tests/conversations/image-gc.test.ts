import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import type { ConversationRun } from '../../src/conversations/contracts.ts';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { createMediaAssetGc } from '../../src/assets/gc.ts';
import { createAssetService } from '../../src/assets/service.ts';
import { defaultStoragePolicy } from '../../src/assets/storage.ts';
import { StorageAccounting } from '../../src/assets/storage-store.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { conversationSchemaSQL } from '../../src/conversations/schema.ts';
import { createConversationService } from '../../src/conversations/service.ts';
import { createConversationStore } from '../../src/conversations/store.ts';
import { createDshConversationEngine } from '../../src/dsh/conversations.ts';
import { installConversationTitles } from '../../src/dsh/conversation-titles.ts';
import { createConversationVision } from '../../src/dsh/vision.ts';
import { GenerationStore } from '../../src/generations/image/store.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { libraryFixture } from '../asset-library/fixture.ts';
import { protocolResponse } from '../onelink/fixture.ts';
import { kernelRuntime, ScriptedModel } from '../support/kernel-runtime.ts';

function callTool(name: string, args: object) {
  const chunks = [
    {
      delta: {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'call_' + randomUUID(),
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      },
      finish_reason: null,
    },
    { delta: {}, finish_reason: 'tool_calls' },
  ].map((choice) => ({
    id: 'chatcmpl_fixture',
    object: 'chat.completion.chunk',
    model: 'test',
    choices: [{ index: 0, ...choice }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }));
  const sse =
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
}

it('returns the owner terminal image card in an old and new native session after claim and physical GC', async () => {
  const f = await libraryFixture();
  await f.pool.query(generationSchemaSQL);
  await f.pool.query(conversationSchemaSQL);
  const obsolete = await f.asset();
  const live = await Promise.all(Array.from({ length: 15 }, () => f.asset()));
  const outputIds = [...live.slice(0, 7), obsolete, ...live.slice(7)];
  const keys = new Set(
    (await f.pool.query<{ raw_key: string }>('SELECT raw_key FROM mio_assets')).rows.map(
      ({ raw_key }) => raw_key,
    ),
  );
  await f.pool.query('UPDATE mio_assets SET staging_deleted_at=now()');
  const objects = {
    ...f.objects,
    hasPendingWrites: () => false,
    head: async (key: string) => {
      if (!keys.has(key)) throw Object.assign(new Error('absent'), { statusCode: 404 });
      return { size: 42, etag: 'fixture' };
    },
    delete: async (key: string) => {
      keys.delete(key);
    },
  };
  const assetService = createAssetService(
    new AssetStore(new Pool({ connectionString: f.database.url })),
    objects,
  );
  const storage = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  const unavailablePool = new Pool({ connectionString: f.database.url });
  await unavailablePool.end();
  const unavailable = new StorageAccounting(unavailablePool, () => defaultStoragePolicy);
  const gc = createMediaAssetGc(new AccountDomainStore(f.pool), objects, [], true);
  const jobs = new GenerationStore(f.pool);
  const jobId = randomUUID();
  const singleJobId = randomUUID();
  const jobCommand = { input: { n: 16 } };
  await f.pool.query(
    `INSERT INTO mio_image_jobs(id,owner_id,request_id,input_hash,command,state)
      VALUES($1,$2,$3,'fixture',$4,'accepted')`,
    [jobId, f.ownerId, randomUUID(), jobCommand],
  );
  const root = await mkdtemp(join(tmpdir(), 'mio-gc-image-history-'));
  const ctx = await kernelRuntime(root, new ScriptedModel([]));
  await ctx.inject(['sessions', 'sessionProjections', 'agents'], installConversationTitles);
  const vision = createConversationVision((owner, id, expected, signal) =>
    assetService.readVisionSource(owner, id, expected, signal),
  );
  const engine = createDshConversationEngine(
    ctx,
    { databaseURL: f.database.url, byok: true },
    {
      listModels: async () => [],
      getImage: (actor, id) => jobs.imageGet(actor.userId, id),
      createImage: async (actor, _id, _model, input) => {
        await storage.protectHolder(actor.userId, {
          type: 'conversation',
          id: 'new-bind',
          assetIds: input.imageAssetIds ?? [],
        });
        throw new Error('new binding should have failed');
      },
    },
    vision,
  );
  const snapshot = {
    providerConfigId: randomUUID(),
    providerRevision: 1,
    credentialVersion: 1,
    catalogVersion: 1,
    modelKey: 'fixture',
    adaptationVersion: 1,
    operation: 'chat',
    profile: 'openai-chat',
    modelRef: 'onelink:chat:test',
    modelId: 'deepseek-v4.1-flash',
    protocol: 'openai-chat',
    capabilityVersion: 'onelink-text-v1',
    maxOutputTokens: 1024,
    apiKey: 'synthetic-key',
    inputModalities: ['text', 'image'],
  } satisfies ConversationRun['snapshot'];
  const conversations = await createConversationStore(f.database.url);
  let protection = storage;
  const service = createConversationService(
    conversations,
    engine,
    {
      selectChat: async () => snapshot,
      resolveChat: async () => snapshot,
      recordVerification: async () => {},
    },
    vision,
    undefined,
    undefined,
    undefined,
    {
      strict: (owner, id, assetIds) =>
        storage.protectHolder(owner, { type: 'conversation', id, assetIds }),
      available: (owner, id, assetIds) =>
        protection.protectAvailableConversationAssets(owner, id, assetIds),
    },
  );
  let calls = 0;
  let tool = () => callTool('get_image_job', { jobId });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      expect(new URL(request.url).origin).toBe('https://api.onelinkai.cloud');
      return calls++ % 2 === 0 ? tool() : protocolResponse(request, '已核对');
    }),
  );
  const run = async (id: string) => {
    const requestId = randomUUID();
    await service.send(f.actor, id, requestId, '查询任务结果');
    await vi.waitFor(async () => {
      expect((await service.request(f.actor, id, requestId)).status).toBe('completed');
    });
  };
  const runMeasured = async (id: string, outputCount: number, survivingCount: number) => {
    const writers = vi.spyOn(conversations, 'assertRequestWriter');
    const queries = vi.spyOn(Client.prototype, 'query');
    try {
      await run(id);
      const reads = queries.mock.calls.flatMap(([sql, values], index) =>
        typeof sql === 'string' && sql.includes('SELECT id,raw_key,content_type FROM mio_assets')
          ? [{ index, ids: (values as unknown[])[1] }]
          : [],
      );
      expect(writers).toHaveBeenCalledTimes(1);
      expect(reads).toHaveLength(1);
      expect(reads[0]!.ids).toHaveLength(outputCount);
      const client = queries.mock.contexts[reads[0]!.index];
      const sql = queries.mock.calls.flatMap(([statement], index) =>
        queries.mock.contexts[index] === client && typeof statement === 'string' ? [statement] : [],
      );
      const transactions = sql.filter((statement) => statement === 'BEGIN').length;
      expect(transactions).toBe(1);
      expect(sql.filter((statement) => statement === 'COMMIT')).toHaveLength(1);
      expect(
        sql.filter((statement) => statement.includes('INSERT INTO mio_asset_holders')),
      ).toHaveLength(survivingCount > 0 ? 1 : 0);
      process.stdout.write(
        `Image job with ${outputCount} outputs retained ${survivingCount} with ${writers.mock.calls.length} writer check, ${reads.length} asset read and ${transactions} hold transaction\n`,
      );
    } finally {
      queries.mockRestore();
      writers.mockRestore();
    }
  };
  const nativeId = async (id: string) => (await conversations.owned(f.actor, id)).dsh_session_id;
  const cards = async (id: string) =>
    (await service.history(f.actor, id, -1, 100)).items.filter((event) => event.role === 'tool');
  try {
    const old = (await service.create(f.actor)).id;
    await run(old);
    expect(await cards(old)).toMatchObject([
      { tool: 'get_image_job', job: { status: 'accepted', assetIds: [] } },
    ]);
    await f.pool.query("UPDATE mio_image_jobs SET state='completed' WHERE id=$1", [jobId]);
    await f.pool.query(
      `INSERT INTO mio_image_outputs(job_id,output_index,asset_id)
       SELECT $1,ordinal-1,id FROM unnest($2::uuid[]) WITH ORDINALITY AS r(id,ordinal)`,
      [jobId, outputIds],
    );
    const claim = await gc.inspect(f.ownerId, obsolete);
    expect(claim?.exactObjectKeys).toHaveLength(1);
    expect(keys.has(claim!.exactObjectKeys[0]!)).toBe(true);
    await run(old);
    expect((await cards(old)).at(-1)).toMatchObject({
      tool: 'get_image_job',
      job: { status: 'completed', assetIds: outputIds },
    });
    expect(await engine.retainedAssetIds!(await nativeId(old))).toEqual(live);
    expect(await gc.inspect(f.ownerId, live[0]!)).toBeNull();
    await expect(assetService.get(f.actor, obsolete)).rejects.toMatchObject({
      status: 404,
      code: 'ASSET_NOT_FOUND',
    });
    expect(await gc.collect(f.ownerId, AbortSignal.timeout(1000))).toEqual({
      done: true,
      remaining: 0,
    });
    expect(keys.has(claim!.exactObjectKeys[0]!)).toBe(false);

    const fresh = (await service.create(f.actor)).id;
    await runMeasured(fresh, 16, 15);
    expect((await cards(fresh))[0]?.job).toEqual((await cards(old)).at(-1)?.job);
    const freshId = await nativeId(fresh);
    expect(await engine.retainedAssetIds!(freshId)).toEqual(live);
    const held = await f.pool.query<{ asset_id: string }>(
      "SELECT asset_id FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='conversation' AND holder_id=$2 ORDER BY asset_id",
      [f.ownerId, fresh],
    );
    expect(held.rows.map(({ asset_id }) => asset_id)).toEqual(live.toSorted());
    expect(JSON.stringify(await cards(fresh))).not.toContain('retainedAssetIds');
    await expect(assetService.get(f.actor, obsolete)).rejects.toMatchObject({
      status: 404,
      code: 'ASSET_NOT_FOUND',
    });
    await expect(
      vision.prepare(f.ownerId, obsolete, AbortSignal.timeout(1000)),
    ).rejects.toMatchObject({ status: 404, code: 'ASSET_NOT_FOUND' });
    await expect(
      storage.protectHolder(f.ownerId, {
        type: 'conversation',
        id: 'new-binding',
        assetIds: [live[0]!, obsolete],
      }),
    ).rejects.toMatchObject({ status: 404, code: 'ASSET_NOT_FOUND' });
    expect(
      (await f.pool.query("SELECT 1 FROM mio_asset_holders WHERE holder_id='new-binding'"))
        .rowCount,
    ).toBe(0);

    await f.pool.query(
      `INSERT INTO mio_image_jobs(id,owner_id,request_id,input_hash,command,state)
       VALUES($1,$2,$3,'fixture','{}','completed')`,
      [singleJobId, f.ownerId, randomUUID()],
    );
    await f.pool.query(
      'INSERT INTO mio_image_outputs(job_id,output_index,asset_id) VALUES($1,0,$2)',
      [singleJobId, obsolete],
    );
    tool = () => callTool('get_image_job', { jobId: singleJobId });
    await runMeasured(fresh, 1, 0);
    expect((await cards(fresh)).at(-1)).toMatchObject({
      job: { jobId: singleJobId, assetIds: [obsolete] },
    });
    expect(await engine.retainedAssetIds!(freshId)).toEqual(live);

    tool = () => callTool('inspect_image_asset', { assetId: obsolete });
    await run(fresh);
    tool = () =>
      callTool('submit_image_job', {
        modelRef: 'fixture-image',
        prompt: 'Edit',
        imageAssetIds: [obsolete],
      });
    await run(fresh);
    tool = () => callTool('get_image_job', { jobId });
    protection = unavailable;
    await run(fresh);
    expect(await cards(fresh)).toHaveLength(2);
    const persisted = (await ctx.mioKernel.readPersistedHistory(freshId)).events;
    const errors = persisted.flatMap((event) =>
      event.type === 'tool/result' && event.data.message.isError
        ? [JSON.stringify(event.data.message)]
        : [],
    );
    expect(errors).toHaveLength(3);
    expect(errors[0]).toContain('ASSET_NOT_FOUND');
    expect(errors[1]).toContain('ASSET_NOT_FOUND');
    expect(errors[2]).toContain('CONVERSATION_STORAGE_UNAVAILABLE');
  } finally {
    vi.unstubAllGlobals();
    await service.close();
    await ctx.fiber.dispose();
    await assetService.close();
    await rm(root, { recursive: true, force: true });
  }
}, 15000);
