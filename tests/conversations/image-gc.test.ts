import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import type { ConversationRun } from '../../src/conversations/contracts.ts';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { createMediaAssetGc } from '../../src/assets/gc.ts';
import { createAssetService } from '../../src/assets/service.ts';
import { defaultStoragePolicy } from '../../src/assets/storage.ts';
import { StorageAccounting } from '../../src/assets/storage-store.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { createDshConversationEngine } from '../../src/dsh/conversations.ts';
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
  const obsolete = await f.asset();
  const live = await f.asset();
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
  const jobCommand = { input: { n: 2 } };
  await f.pool.query(
    `INSERT INTO mio_image_jobs(id,owner_id,request_id,input_hash,command,state)
      VALUES($1,$2,$3,'fixture',$4,'accepted')`,
    [jobId, f.ownerId, randomUUID(), jobCommand],
  );
  const root = await mkdtemp(join(tmpdir(), 'mio-gc-image-history-'));
  const ctx = await kernelRuntime(root, new ScriptedModel([]));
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
    apiKey: 'synthetic-key',
    inputModalities: ['text', 'image'],
  } satisfies ConversationRun['snapshot'];
  const old = 'old-image-session';
  const fresh = 'new-image-session';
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
  const run = async (id: string, useStorage = storage) => {
    const requestId = randomUUID();
    const binding: ConversationRun = {
      userId: f.ownerId,
      conversationId: id,
      dshSessionId: id,
      requestId,
      snapshot,
      protectAssetIds: (assetIds) =>
        useStorage.protectHolder(f.ownerId, { type: 'conversation', id, assetIds }),
      observe: async () => {},
    };
    expect(
      await engine.run(
        id,
        requestId,
        '查询任务结果',
        async () => {},
        () => {},
        binding,
      ),
    ).toBe('completed');
  };
  const cards = async (id: string) =>
    (await engine.history(id, -1, 100)).items.filter((event) => event.role === 'tool');
  try {
    await engine.create(old, snapshot);
    await run(old);
    expect(await cards(old)).toMatchObject([
      { tool: 'get_image_job', job: { status: 'accepted', assetIds: [] } },
    ]);
    await f.pool.query("UPDATE mio_image_jobs SET state='completed' WHERE id=$1", [jobId]);
    await f.pool.query(
      'INSERT INTO mio_image_outputs(job_id,output_index,asset_id) VALUES($1,0,$2),($1,1,$3)',
      [jobId, obsolete, live],
    );
    const claim = await gc.inspect(f.ownerId, obsolete);
    expect(claim?.exactObjectKeys).toHaveLength(1);
    expect(keys.has(claim!.exactObjectKeys[0]!)).toBe(true);
    await run(old);
    expect((await cards(old)).at(-1)).toMatchObject({
      tool: 'get_image_job',
      job: { status: 'completed', assetIds: [obsolete, live] },
    });
    expect(await engine.retainedAssetIds!(old)).toEqual([live]);
    expect(await gc.inspect(f.ownerId, live)).toBeNull();
    await expect(assetService.get(f.actor, obsolete)).rejects.toMatchObject({
      status: 404,
      code: 'ASSET_NOT_FOUND',
    });
    expect(await gc.collect(f.ownerId, AbortSignal.timeout(1000))).toEqual({
      done: true,
      remaining: 0,
    });
    expect(keys.has(claim!.exactObjectKeys[0]!)).toBe(false);

    await engine.create(fresh, snapshot);
    await run(fresh);
    expect((await cards(fresh))[0]?.job).toEqual((await cards(old)).at(-1)?.job);
    expect(await engine.retainedAssetIds!(fresh)).toEqual([live]);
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
        assetIds: [obsolete],
      }),
    ).rejects.toMatchObject({ status: 404, code: 'ASSET_NOT_FOUND' });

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
    await run(fresh, unavailable);
    expect(await cards(fresh)).toHaveLength(1);
    const persisted = (await ctx.mioKernel.readPersistedHistory(fresh)).events;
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
    await engine.close();
    await ctx.fiber.dispose();
    await assetService.close();
    await rm(root, { recursive: true, force: true });
  }
}, 15000);
