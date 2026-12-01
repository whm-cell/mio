import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Client } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { createAssetLibraryHandler } from '../../src/asset-library/http.ts';
import { createAssetLibraryService } from '../../src/asset-library/service.ts';
import { createAssetLibraryStore } from '../../src/asset-library/store.ts';
import { createMediaAssetGc } from '../../src/assets/gc.ts';
import { createAssetHandler } from '../../src/assets/http.ts';
import { createAssetService } from '../../src/assets/service.ts';
import { createAssetStore } from '../../src/assets/store.ts';
import { createGenerationHandler } from '../../src/generations/image/http.ts';
import type { ImageRequestParameters } from '../../src/generations/image/contracts.ts';
import type { ImageParameterView } from '../../src/providers/contracts.ts';
import { createProviderHandler } from '../../src/providers/http.ts';
import { listenLoopback } from '../support/http-server.ts';
import { generationFixture } from './fixture.ts';

const assetPath = '/api/v1/assets';
const historyPath = '/api/v1/asset-history';
const imageHistory = historyPath + '?source=workbench&mediaType=image';
const imagePath = '/api/v1/compute/images';
const modelsPath = '/api/v1/providers/onelink/models';

async function fixture(extraModelId?: string) {
  const f = await generationFixture(extraModelId);
  onTestFinished(() => f.close());
  const objects = {
    ...f.objects,
    uploadUrl: (key: string) => base + '/fixture-direct/' + key,
    originalUrl: (key: string) => base + '/fixture-direct/' + key,
    async copy(from: string, to: string, etag: string) {
      const object = f.stored.get(from);
      if (!object || object.etag !== etag || f.stored.has(to)) throw new Error('fixture copy');
      f.stored.set(to, object);
      return { etag };
    },
    async delete(key: string) {
      f.stored.delete(key);
    },
    hasPendingWrites: () => false,
  };
  const generation = await f.start();
  const asset = createAssetService(await createAssetStore(f.database.url), objects);
  onTestFinished(() => asset.close());
  const library = createAssetLibraryService(
    await createAssetLibraryStore(f.database.url, false),
    objects,
    false,
  );
  onTestFinished(() => library.close());
  const origin = 'https://workbench.fixture';
  const identity = async (headers: Headers) =>
    headers.get('cookie') === 'other' ? { userId: 'other', sessionId: 'other' } : f.actor;
  const assetHandler = createAssetHandler(asset, identity, [origin]);
  const historyHandler = createAssetLibraryHandler(library, identity, [origin]);
  const generationHandler = createGenerationHandler(generation, identity, [origin]);
  const providerHandler = createProviderHandler(f.provider, identity, [origin]);
  const server = createServer(async (request, response) => {
    const path = request.url ?? '';
    if (request.method === 'PUT' && path.startsWith('/fixture-direct/')) {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      f.stored.set(path.slice('/fixture-direct/'.length), { bytes, sha256, etag: sha256 });
      response.writeHead(200).end();
    } else if (path.startsWith(imagePath)) await generationHandler(request, response);
    else if (path.startsWith(modelsPath)) await providerHandler(request, response);
    else if (
      path.startsWith(historyPath) ||
      path.startsWith('/api/v1/recycle-bin') ||
      path === assetPath + '/resolve'
    )
      await historyHandler(request, response);
    else await assetHandler(request, response);
  });
  const address = await listenLoopback(server);
  const base = `http://127.0.0.1:${address.port}`;
  onTestFinished(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  const call = (path: string, body?: object, cookie = 'owner') =>
    fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        origin,
        cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const upload = async () => {
    const response = await call(assetPath + '/uploads', {
      filename: 'reference.png',
      contentType: 'image/png',
      size: f.bytes.length,
    });
    expect(response.status).toBe(201);
    const { assetId, uploadUrl } = (await response.json()) as {
      assetId: string;
      uploadUrl: string;
    };
    expect((await fetch(uploadUrl, { method: 'PUT', body: new Uint8Array(f.bytes) })).status).toBe(
      200,
    );
    const confirmed = await call(`${assetPath}/${assetId}/complete`, {});
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toMatchObject({ assetId, status: 'ready' });
    const { rows } = await f.pool.query<{ raw_key: string }>(
      'SELECT raw_key FROM mio_assets WHERE id=$1',
      [assetId],
    );
    return { assetId, key: rows[0]!.raw_key };
  };
  const completed = async (jobId: string) => {
    await vi.waitFor(
      async () =>
        expect(await generation.getImage(f.actor, jobId)).toMatchObject({ status: 'completed' }),
      { timeout: 6000 },
    );
    return generation.getImage(f.actor, jobId);
  };
  const submit = async (parameters: ImageRequestParameters) => {
    const response = await call(imagePath, {
      modelRef: f.modelRef,
      requestId: randomUUID(),
      parameters,
    });
    expect(response.status, await response.clone().text()).toBe(202);
    const job = (await response.json()) as { jobId: string };
    return completed(job.jobId);
  };
  const domain = new AccountDomainStore(f.pool);
  const collector = createMediaAssetGc(domain, objects, [], true);
  const observeGc = createMediaAssetGc(domain, objects, [], false);
  return { ...f, generation, library, call, completed, submit, upload, collector, observeGc };
}

it('groups four public edit outputs, excludes a tool task and retains ordered direct-upload references through restore', async () => {
  const f = await fixture();
  const first = await f.upload();
  const second = await f.upload();
  const parameters = {
    prompt: 'Retain the display prompt for edits',
    operation: 'edit',
    size: '1024x1024',
    n: 4,
    imageAssetIds: [second.assetId, first.assetId],
    maskAssetId: first.assetId,
  } as const satisfies Omit<ImageRequestParameters, 'imageAssetIds'> & {
    imageAssetIds: readonly string[];
  };
  const query = vi.spyOn(Client.prototype, 'query');
  let job: Awaited<ReturnType<typeof f.submit>>;
  try {
    job = await f.submit({ ...parameters, imageAssetIds: [...parameters.imageAssetIds] });
    const start = query.mock.calls.findIndex(
      ([sql]) =>
        typeof sql === 'string' &&
        sql.includes('FROM mio_image_executions WHERE job_id=$1 AND claim_id=$2 FOR UPDATE'),
    );
    expect(start).toBeGreaterThanOrEqual(0);
    const client = query.mock.contexts[start];
    const sql = query.mock.calls
      .slice(start)
      .filter((_, index) => query.mock.contexts[start + index] === client)
      .map(([statement]) => String(statement));
    const commit = sql.indexOf('COMMIT');
    expect(commit).toBeGreaterThan(0);
    const materialization = sql.slice(0, commit);
    expect(
      materialization.filter((statement) => statement.includes('mio:closed-account:')),
    ).toHaveLength(1);
    expect(
      materialization.filter((statement) =>
        statement.includes('FROM mio_storage_usage WHERE owner_id=$1 FOR UPDATE'),
      ),
    ).toHaveLength(1);
    expect(
      materialization.filter(
        (statement) =>
          statement.includes('FROM mio_assets WHERE owner_id=$1') &&
          statement.includes('FOR UPDATE'),
      ),
    ).toHaveLength(2);
    expect(
      materialization.filter((statement) => statement.includes('FROM mio_asset_gc_objects')),
    ).toHaveLength(2);
  } finally {
    query.mockRestore();
  }
  const tool = await f.generation.createImage(
    f.actor,
    randomUUID(),
    f.modelRef,
    {
      prompt: 'tool result',
    },
    { signal: new AbortController().signal },
  );
  await f.completed(tool.jobId);
  const workbench = await f.call(imageHistory).then((r) => r.json());
  const all = await f.call(historyPath).then((r) => r.json());
  expect(workbench.items).toHaveLength(4);
  expect(all.items).toHaveLength(5);
  const slots = new Map<number, string>();
  for (const item of workbench.items) {
    slots.set(item.outputIndex, item.historyId);
    expect(item).toMatchObject({
      taskId: job.jobId,
      displayPrompt: null,
      assetId: job.outputs[item.outputIndex]!.assetId,
      sourceSnapshot: { modelRef: f.modelRef, parameters },
    });
    expect(all.items).toContainEqual(item);
    expect(item.sourceSnapshot.parameters).not.toHaveProperty('providerPrompt');
  }
  expect([...slots.keys()].sort()).toEqual([0, 1, 2, 3]);
  const toolHistory = all.items.find((item: { taskId: string }) => item.taskId === tool.jobId);
  expect(toolHistory).toBeDefined();
  const historyId = slots.get(0)!;
  const assetIds = parameters.imageAssetIds;
  const resolve = (id: string, cookie = 'owner') =>
    f.call(
      assetPath + '/resolve',
      {
        assetIds,
        historyId: id,
      },
      cookie,
    );
  expect(await resolve(historyId).then((r) => r.json())).toMatchObject({
    assets: assetIds.map((assetId) => ({ assetId, available: true })),
  });
  for (const denied of [
    await resolve(historyId, 'other'),
    await resolve(toolHistory.historyId),
    await resolve(randomUUID()),
  ]) {
    expect(denied.status).toBe(200);
    expect(await denied.json()).toMatchObject({
      assets: assetIds.map((assetId) => ({ assetId, available: false })),
    });
  }
  expect(
    (await f.call(assetPath + '/resolve', { assetIds, historyId, canvasId: randomUUID() })).status,
  ).toBe(400);
  expect((await f.call(assetPath + '/resolve', { assetIds, historyId: 'invalid' })).status).toBe(
    400,
  );
  expect(
    (
      await f.pool.query(
        `SELECT holder_type,count(*)::int AS count FROM mio_asset_holders WHERE asset_id=ANY($1::uuid[])
     GROUP BY holder_type ORDER BY holder_type`,
        [assetIds],
      )
    ).rows,
  ).toContainEqual({ holder_type: 'history_input', count: 8 });
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM mio_asset_holders WHERE asset_id=ANY($1::uuid[]) AND holder_type='asset'",
        [assetIds],
      )
    ).rowCount,
  ).toBe(0);
  expect(await f.collector.inspect(f.actor.userId, first.assetId)).toBeNull();

  expect(
    await f
      .call(historyPath + '/clear', {
        requestId: randomUUID(),
        source: 'workbench',
        mediaType: 'image',
      })
      .then((r) => r.json()),
  ).toEqual({ clearedCount: 4 });
  const recycled = await resolve(historyId);
  expect(recycled.status).toBe(200);
  expect(await recycled.json()).toMatchObject({
    assets: assetIds.map((assetId) => ({ assetId, available: false })),
  });
  expect(await f.collector.inspect(f.actor.userId, first.assetId)).toBeNull();
  const batches = await f.call('/api/v1/recycle-bin').then((r) => r.json());
  const batchId = batches.items.find(
    (item: { rootId: string }) => item.rootId === historyId,
  ).recycleBatchId;
  expect(
    (await f.call('/api/v1/recycle-bin/restores', { requestId: randomUUID(), batchIds: [batchId] }))
      .status,
  ).toBe(200);
  const restored = await resolve(historyId);
  expect(restored.status).toBe(200);
  const resolvedIds = (await restored.json()).assets.map(
    (item: { available: boolean; assetId: string }) => {
      expect(item.available).toBe(true);
      return item.assetId;
    },
  );
  expect(resolvedIds).toEqual(assetIds);
  const next = await f.submit({ ...parameters, n: 1, imageAssetIds: resolvedIds });
  expect(next.assetIds).toHaveLength(1);
  expect(f.transport).toHaveBeenCalledTimes(3);
}, 20000);

it.each(['Ark', 'Vidu'] as const)(
  'reads %s effective history parameters and submits a new request filtered by the live model response',
  async (driver) => {
    const ark = driver === 'Ark';
    const modelId = ark ? 'doubao-seedream-5.0-lite' : 'image-vidu-q2';
    const f = await fixture(modelId);
    if (ark)
      await f.pool.query(
        `UPDATE mio_provider_model_routes SET param_spec=jsonb_set(param_spec,'{allowedSizes}','["3K"]')
          WHERE raw_model_id=$1 AND operation='image.generate'`,
        [modelId],
      );
    const parameters = {
      prompt: driver + ' history',
      ...(!ark ? { size: '2K', async: true } : {}),
    };
    const original = { requestId: randomUUID(), modelRef: f.asyncModelRef, parameters };
    const accepted = await f.call(imagePath, original);
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    const { jobId } = await accepted.json();
    const job = await f.completed(jobId);
    expect(
      (
        await f.pool.query(
          "SELECT command#>>'{input,size}' AS size FROM mio_image_jobs WHERE id=$1",
          [jobId],
        )
      ).rows,
    ).toEqual([{ size: '2K' }]);
    const history = await f.call(imageHistory);
    expect(history.status).toBe(200);
    const { items } = (await history.json()) as {
      items: { sourceSnapshot: { modelRef: string; parameters: ImageRequestParameters } }[];
    };
    expect(items).toEqual([
      expect.objectContaining({
        taskId: jobId,
        assetId: job.assetIds[0],
        sourceSnapshot: {
          modelRef: f.asyncModelRef,
          parameters: { ...parameters, size: '2K', operation: 'generate', n: 1 },
        },
      }),
    ]);
    const snapshot = items[0]!.sourceSnapshot;
    const models = await f.call(modelsPath);
    expect(models.status).toBe(200);
    const catalog = (await models.json()) as {
      items: { modelRef: string; image?: { parameters: ImageParameterView } }[];
    };
    const current = catalog.items.find((model) => model.modelRef === snapshot.modelRef)!.image!
      .parameters;
    expect(current).toMatchObject(
      ark
        ? {
            allowExplicitN: true,
            defaultSize: '2K',
            allowedSizes: ['3K'],
            allowCustomDimensions: false,
          }
        : {
            allowExplicitN: false,
            requiresAsync: true,
            allowedSizes: ['1080p', '2K', '4K'],
            allowCustomDimensions: false,
          },
    );

    const replayed = await f.call(imagePath, original);
    expect(replayed.status).toBe(202);
    expect(await replayed.json()).toEqual(job);
    const changed = await f.call(imagePath, {
      ...original,
      parameters: { ...parameters, ...(ark ? { size: '2K' } : { n: 1 }) },
    });
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ error: { code: 'REQUEST_CONFLICT' } });
    const requestId = randomUUID();
    const denied = await f.call(imagePath, { requestId, ...snapshot });
    expect(denied.status).toBe(400);
    expect(await denied.json()).toMatchObject({ error: { code: 'IMAGE_INPUT_INVALID' } });
    const submit = ark ? f.transport : f.asyncTransport.submit;
    expect(submit).toHaveBeenCalledOnce();

    const filtered = { ...snapshot.parameters };
    if (!current.allowExplicitN) delete filtered.n;
    if (filtered.size && !current.allowedSizes?.includes(filtered.size)) delete filtered.size;
    expect(filtered).toEqual(
      ark
        ? { ...parameters, operation: 'generate', n: 1 }
        : { ...parameters, operation: 'generate' },
    );
    const newRequest = await f.call(imagePath, { requestId, ...snapshot, parameters: filtered });
    expect(newRequest.status, await newRequest.clone().text()).toBe(202);
    const nextJob = await newRequest.json();
    expect(nextJob.jobId).not.toBe(jobId);
    await f.completed(nextJob.jobId);
    expect(submit).toHaveBeenCalledTimes(2);
    if (ark)
      expect(JSON.parse(String(f.transport.mock.calls[1]![1]?.body))).toMatchObject({ size: '2K' });
  },
);

it.each(['purges', 'empty', 'expiry'] as const)(
  'releases history_input in the %s transition and physically collects the unreferenced raw upload',
  async (purge) => {
    const f = await fixture();
    const input = await f.upload();
    const inputSize = f.bytes.length;
    await f.submit({ prompt: 'reference', operation: 'edit', imageAssetId: input.assetId });
    const page = await f.call(imageHistory).then((r) => r.json());
    const historyId = page.items[0].historyId as string;
    const holders = () =>
      f.pool.query(
        "SELECT 1 FROM mio_asset_holders WHERE holder_type='history_input' AND holder_id=$1",
        [historyId],
      );
    expect((await holders()).rowCount).toBe(1);
    const deleted = await f.call(historyPath + '/deletions', {
      requestId: randomUUID(),
      historyIds: [historyId],
    });
    expect(deleted.status).toBe(200);
    const batchId = (await deleted.json()).items[0].recycleBatchId as string;
    expect((await holders()).rowCount).toBe(1);
    const usage = () =>
      f.pool.query<{ used_bytes: string }>(
        'SELECT used_bytes FROM mio_storage_usage WHERE owner_id=$1',
        [f.actor.userId],
      );
    const before = Number((await usage()).rows[0]!.used_bytes);
    await f.pool
      .query(`CREATE FUNCTION check_purged_reference() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM changed h JOIN mio_asset_holders r
          ON r.owner_id=h.owner_id AND r.holder_id=h.id::text AND r.holder_type='history_input'
          WHERE h.state='purged') THEN RAISE EXCEPTION 'PURGED_REFERENCE_STILL_HELD'; END IF;
        RETURN NULL;
      END $$;
      CREATE TRIGGER check_purged_reference AFTER UPDATE ON mio_asset_history
      REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION check_purged_reference()`);
    const exact = { assetId: input.assetId, ownerId: f.actor.userId, exactObjectKeys: [input.key] };
    if (purge === 'expiry') {
      await f.pool.query(
        `UPDATE mio_recycle_batches SET deleted_at=statement_timestamp()-interval '31 days',
         expires_at=statement_timestamp()-interval '1 day' WHERE id=$1`,
        [batchId],
      );
      expect(await f.observeGc.inspect(f.actor.userId, input.assetId)).toEqual(exact);
      expect((await holders()).rowCount).toBe(1);
      expect(await f.library.recycle.expire()).toBe(1);
    } else {
      const response = await f.call('/api/v1/recycle-bin/' + purge, {
        requestId: randomUUID(),
        ...(purge === 'purges' ? { batchIds: [batchId] } : {}),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ purgedBatchCount: 1 });
    }
    expect((await holders()).rowCount).toBe(0);
    expect(await f.collector.inspect(f.actor.userId, input.assetId)).toEqual(exact);
    expect(
      (await f.pool.query('SELECT state FROM mio_asset_history WHERE id=$1', [historyId])).rows,
    ).toEqual([{ state: 'purged' }]);
    expect(f.stored.has(input.key)).toBe(true);
    await f.collector.collect(f.actor.userId, new AbortController().signal);
    expect(f.stored.has(input.key)).toBe(false);
    expect(
      (await f.pool.query('SELECT state FROM mio_assets WHERE id=$1', [input.assetId])).rows,
    ).toEqual([{ state: 'expired' }]);
    expect(
      (await f.pool.query('SELECT 1 FROM mio_storage_objects WHERE object_key=$1', [input.key]))
        .rowCount,
    ).toBe(0);
    expect(Number((await usage()).rows[0]!.used_bytes)).toBeLessThanOrEqual(before - inputSize);
    expect(
      await f
        .call(assetPath + '/resolve', { assetIds: [input.assetId], historyId })
        .then((r) => r.json()),
    ).toMatchObject({ assets: [{ assetId: input.assetId, available: false }] });
  },
  15000,
);
