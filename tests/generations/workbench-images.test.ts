import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Client } from 'pg';
import sharp from 'sharp';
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
import {
  bindImageSceneFixture,
  findFixtureRoute,
  makeKlingExpandRoute,
} from '../providers/fixtures/onelink-routes-fixture.ts';
import { listenLoopback } from '../support/http-server.ts';
import { generationFixture } from './fixture.ts';

const assetPath = '/api/v1/assets';
const historyPath = '/api/v1/asset-history';
const imageHistory = historyPath + '?source=workbench&mediaType=image';
const imagePath = '/api/v1/compute/images';
const modelsPath = '/api/v1/providers/onelink/models';

async function fixture(extraModelId?: string, useAsyncProtocol = false) {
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
  const generation = await f.start(
    useAsyncProtocol
      ? {
          transport: f.transport,
          download: async (url, signal, consume) =>
            consume(await f.transport(url, { method: 'GET', redirect: 'error', signal })),
        }
      : undefined,
  );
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

it.each(['generate', 'edit'] as const)(
  'sends an exact 4K fallback chain ending on %s and retains a reusable scene history',
  async (settlesWith) => {
    const f = await fixture();
    const sceneKey = 'image.smart_upscale';
    const openai = findFixtureRoute('gpt-image-2', 'image.generate');
    const gpt = {
      ...openai,
      rawModelId: 'gpt-image-2.6-flare',
      paramSpec: {
        ...openai.paramSpec,
        allowedSizes: ['4K'],
        allowedAspectRatios: ['16:9', '1:1'],
        resolutionSizeMap: { '4K': { '16:9': '3840x2160', '1:1': '2880x2880' } },
      },
    };
    const seedream = findFixtureRoute('doubao-seedream-5.0-lite', 'image.generate');
    const backupGpt = { ...gpt, rawModelId: 'gpt-image-2.6-backup' };
    await bindImageSceneFixture(f.pool, f.provider, sceneKey, [gpt, seedream, backupGpt]);
    const listing = await f.call(modelsPath + '?category=image');
    expect(listing.status).toBe(200);
    const catalog = await listing.json();
    expect(catalog.scenes[sceneKey]).toEqual({
      available: true,
      supportedSizes: ['2K', '3K', '4K'],
    });
    expect(JSON.stringify(catalog)).not.toMatch(/gpt-image-2\.6|doubao-seedream-5\.0-lite/);
    const source = await f.upload();
    const parameters = {
      prompt: '提升画面细节',
      size: '4K',
      aspect_ratio: '16:9',
      imageAssetId: source.assetId,
    };
    const body = {
      requestId: randomUUID(),
      sceneKey,
      parameters:
        settlesWith === 'edit'
          ? { ...parameters, imageAssetId: undefined, imageAssetIds: [source.assetId] }
          : parameters,
    };
    for (const invalid of [
      { ...body, modelRef: f.modelRef },
      { ...body, modelRef: null },
      { ...body, sceneKey: 'image.inpaint' },
      ...[
        { size: '1K' },
        { size: undefined },
        { imageAssetId: undefined },
        { imageAssetIds: [source.assetId] },
        { imageAssetId: undefined, imageAssetIds: [source.assetId, randomUUID()] },
        { geometry: { left: 16, top: 0, right: 0, bottom: 0 } },
        { maskAssetId: source.assetId },
        { operation: 'edit' },
        { async: false },
        { n: 1 },
      ].map((extra) => ({ ...body, parameters: { ...parameters, ...extra } })),
    ]) {
      const response = await f.call(imagePath, invalid);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'IMAGE_INPUT_INVALID' } });
    }
    expect(f.transport).not.toHaveBeenCalled();

    f.transport.mockResolvedValueOnce(Response.json({}, { status: 429 }));
    if (settlesWith === 'edit')
      f.transport.mockResolvedValueOnce(Response.json({}, { status: 429 }));
    const accepted = await f.call(imagePath, body);
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    const initial = await accepted.json();
    const completed = await f.completed(initial.jobId);
    expect(completed).toMatchObject({ requestedCount: 1, outputs: [{ index: 0 }] });
    expect(JSON.stringify(completed)).not.toMatch(/gpt-image|seedream|modelRef|upstreamTaskId/);

    const requests = f.transport.mock.calls;
    expect(requests.map(([url]) => new URL(String(url)).pathname)).toEqual([
      gpt.editPath,
      seedream.submitPath,
      ...(settlesWith === 'edit' ? [backupGpt.editPath] : []),
    ]);
    for (const [index, route] of [
      [0, gpt],
      ...(settlesWith === 'edit' ? [[2, backupGpt] as const] : []),
    ] as const) {
      const form = requests[index]![1]?.body as FormData;
      expect(form.get('model')).toBe(route.rawModelId);
      expect(form.get('size')).toBe('3840x2160');
      expect(form.get('aspect_ratio')).toBeNull();
      expect(form.getAll('image')).toHaveLength(1);
      expect(form.getAll('image[]')).toHaveLength(0);
      expect(Buffer.from(await (form.get('image') as File).arrayBuffer())).toEqual(f.bytes);
    }
    const generate = JSON.parse(String(requests[1]![1]?.body));
    expect(generate).toMatchObject({
      model: seedream.rawModelId,
      size: '4K',
      image: 'data:image/png;base64,' + f.bytes.toString('base64'),
    });
    expect(generate).not.toHaveProperty('aspect_ratio');
    expect(generate).not.toHaveProperty('async');
    const { rows } = await f.pool.query('SELECT command,admitted FROM mio_image_jobs WHERE id=$1', [
      initial.jobId,
    ]);
    expect(rows[0].admitted.modelId).toBe(
      (settlesWith === 'edit' ? backupGpt : seedream).rawModelId,
    );
    expect(rows[0].command.input).not.toHaveProperty('async');
    const history = await f.call(imageHistory).then((response) => response.json());
    expect(history.items).toHaveLength(1);
    expect(history.items[0]).toMatchObject({ taskId: initial.jobId, displayPrompt: null });
    expect(history.items[0].sourceSnapshot).toEqual({
      sceneKey,
      parameters: {
        prompt: parameters.prompt,
        size: parameters.size,
        aspect_ratio: parameters.aspect_ratio,
        imageAssetIds: [source.assetId],
      },
    });
    expect(
      await f.call(imageHistory, undefined, 'other').then((response) => response.json()),
    ).toMatchObject({ items: [] });

    await f.pool.query(
      'DELETE FROM mio_provider_scene_binding_models WHERE scene_key=$1 AND priority>0',
      [sceneKey],
    );
    await f.pool.query('UPDATE mio_provider_scene_bindings SET enabled=false WHERE scene_key=$1', [
      sceneKey,
    ]);
    const replay = await f.call(imagePath, body);
    expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual(completed);
    expect(f.transport).toHaveBeenCalledTimes(settlesWith === 'edit' ? 3 : 2);

    const wrongModel = await f.call(imagePath, {
      requestId: body.requestId,
      modelRef: 'scene:' + sceneKey,
      parameters: body.parameters,
    });
    expect(wrongModel.status).toBe(409);
    expect(await wrongModel.json()).toMatchObject({ error: { code: 'REQUEST_CONFLICT' } });
    if (settlesWith === 'edit') {
      await f.provider.importRoutes([{ ...gpt, rawModelId: 'gpt-image-2' }]);
      const modelRequest = {
        requestId: randomUUID(),
        modelRef: f.modelRef,
        parameters: body.parameters,
      };
      const modelJob = await f.call(imagePath, modelRequest);
      expect(modelJob.status, await modelJob.clone().text()).toBe(202);
      const conflict = await f.call(imagePath, { ...body, requestId: modelRequest.requestId });
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ error: { code: 'REQUEST_CONFLICT' } });
      const { jobId } = await modelJob.json();
      await f.completed(jobId);
      expect(f.transport).toHaveBeenCalledTimes(4);
    }
  },
);

it('passes the requested upscale tier through an ordinary OpenAI edit when the matrix misses', async () => {
  const f = await fixture();
  const sceneKey = 'image.smart_upscale';
  const gpt = findFixtureRoute('gpt-image-2', 'image.generate');
  const route = {
    ...gpt,
    rawModelId: 'ordinary-upscale',
    editPath: null,
    requestDefaults: { defaultSize: '4K' },
    paramSpec: {
      ...gpt.paramSpec,
      supportedOperations: ['generate'],
      maxReferenceImages: 0,
      allowedInputImageTypes: [],
      allowMaskPng: false,
      allowedSizes: ['4K'],
      allowedAspectRatios: ['1:1', '16:9'],
      resolutionSizeMap: { '4K': { '1:1': '2880x2880', '16:9': '3840x2160' } },
    },
  };
  await bindImageSceneFixture(f.pool, f.provider, sceneKey, [route]);
  const source = await f.upload();
  const cases = [
    { size: '2K', aspect_ratio: '16:9' },
    { size: '3K', aspect_ratio: '1:1' },
    { size: '4K' },
    { size: '4K', aspect_ratio: '9:16' },
  ];
  for (const parameters of cases) {
    const response = await f.call(imagePath, {
      sceneKey,
      requestId: randomUUID(),
      parameters: { prompt: '保持构图', imageAssetId: source.assetId, ...parameters },
    });
    expect(response.status, await response.clone().text()).toBe(202);
    const job = await f.completed((await response.json()).jobId);
    const [url, options] = f.transport.mock.calls.at(-1)!;
    expect(new URL(String(url)).pathname).toBe('/v1/images/edits');
    const form = options?.body as FormData;
    expect(form.get('size')).toBe(parameters.size);
    expect(form.get('aspect_ratio')).toBeNull();
    expect(form.getAll('image')).toHaveLength(1);
    const { rows } = await f.pool.query('SELECT command FROM mio_image_jobs WHERE id=$1', [
      job.jobId,
    ]);
    expect(rows[0].command.input).not.toHaveProperty('aspect_ratio');
    expect(rows[0].command.route.paramSpec.resolutionSizeMap).toBeNull();
    expect(rows[0].command.route.paramSpec.allowedSizes).toContain(parameters.size);
    expect(rows[0].command.sceneRouting.requestedAspectRatio).toBe(parameters.aspect_ratio);
  }
  expect(f.transport).toHaveBeenCalledTimes(cases.length);
  const snapshot = await f.provider.snapshotSceneImage(f.actor, sceneKey);
  expect(snapshot.candidates[0]?.route).toMatchObject({
    editPath: null,
    paramSpec: route.paramSpec,
    requestDefaults: route.requestDefaults,
  });
});

it('groups four public edit outputs, excludes a tool task and retains ordered direct-upload references through restore', async () => {
  const f = await fixture();
  const first = await f.upload();
  const second = await f.upload();
  const parameters = {
    prompt: 'Retain the display prompt for edits',
    size: '1024x1024',
    n: 4,
    imageAssetIds: [second.assetId, first.assetId],
  };
  const query = vi.spyOn(Client.prototype, 'query');
  let job: Awaited<ReturnType<typeof f.submit>>;
  try {
    job = await f.submit(parameters);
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
    const locks = materialization.filter(
      (statement) => statement.includes('FROM mio_assets ') && statement.includes('FOR UPDATE'),
    );
    expect(locks).toHaveLength(2);
    expect(locks).toEqual([
      expect.stringContaining('FROM mio_assets WHERE owner_id=$1 AND id=ANY($2::uuid[])'),
      expect.stringContaining('FROM mio_assets a WHERE owner_id=$1 AND id=ANY($2::uuid[])'),
    ]);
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
    expect(item.sourceSnapshot.parameters).toEqual(parameters);
  }
  expect([...slots.keys()].sort()).toEqual([0, 1, 2, 3]);
  const toolHistory = all.items.find((item: { taskId: string }) => item.taskId === tool.jobId);
  expect(toolHistory).toBeDefined();
  expect(toolHistory.sourceSnapshot.modelRef).toBe(f.modelRef);
  expect(toolHistory.sourceSnapshot.parameters).toEqual({ n: 1 });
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

it.each([
  { driver: 'Ark', declaredMaxN: 4 },
  { driver: 'Vidu', declaredMaxN: 1 },
  { driver: 'Vidu', declaredMaxN: 2 },
] as const)(
  'replays $driver intent and resubmits history with a declared maxN of $declaredMaxN',
  async ({ driver, declaredMaxN }) => {
    const ark = driver === 'Ark';
    const modelId = ark ? 'doubao-seedream-5.0-lite' : 'image-vidu-q2';
    const f = await fixture(modelId);
    const route = findFixtureRoute(modelId, 'image.generate');
    if (declaredMaxN === 2) {
      await f.provider.importRoutes([
        { ...route, paramSpec: { ...route.paramSpec, maxN: declaredMaxN } },
      ]);
      expect(
        (await f.provider.listImageModels(f.actor)).find((item) => item.modelId === modelId),
      ).toMatchObject({ maxN: 2, allowExplicitN: false });
    }
    const reference = await f.upload();
    const parameters = {
      prompt: driver + ' history',
      imageAssetIds: [reference.assetId],
      ...(!ark ? { size: '2K' } : {}),
    };
    const original = { requestId: randomUUID(), modelRef: f.asyncModelRef, parameters };
    const accepted = await f.call(imagePath, original);
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    const { jobId } = await accepted.json();
    const job = await f.completed(jobId);
    const { rows } = await f.pool.query(
      `SELECT command->'input' AS input, admitted FROM mio_image_jobs WHERE id=$1`,
      [jobId],
    );
    expect(rows[0].input).toMatchObject({ operation: 'generate', size: '2K' });
    expect(rows[0].input).not.toHaveProperty('n');
    if (ark) {
      expect(rows[0].input).not.toHaveProperty('async');
      expect(rows[0].admitted).not.toHaveProperty('async');
    } else {
      expect(rows[0].input.async).toBe(true);
      expect(rows[0].admitted.async).toEqual({
        operations: ['generate'],
        maxQueries: 16,
        maxAgeSeconds: 3600,
      });
    }
    const history = await f.call(imageHistory);
    expect(history.status).toBe(200);
    const { items } = (await history.json()) as {
      items: { sourceSnapshot: { modelRef: string; parameters: ImageRequestParameters } }[];
    };
    const snapshot = items[0]!.sourceSnapshot;
    expect(items).toEqual([
      expect.objectContaining({
        taskId: jobId,
        assetId: job.assetIds[0],
        sourceSnapshot: {
          modelRef: f.asyncModelRef,
          parameters: { ...parameters, size: '2K', n: 1 },
        },
      }),
    ]);
    const modelParameters = async () => {
      const models = await f.call(modelsPath);
      expect(models.status).toBe(200);
      const catalog = (await models.json()) as {
        items: { modelRef: string; image?: { parameters: ImageParameterView } }[];
      };
      return catalog.items.find((model) => model.modelRef === snapshot.modelRef)?.image?.parameters;
    };
    expect(await modelParameters()).toEqual({
      allowedAspectRatios: [],
      allowedSizes: ark ? ['1024x1024', '2K', '3K', '4K'] : ['1080p', '2K', '4K'],
      defaultSize: ark ? '2K' : null,
      maxN: ark ? 4 : 1,
      maxReferenceImages: ark ? 14 : 7,
      allowedInputImageTypes: ['image/jpeg', 'image/png', 'image/webp'],
    });

    const replayed = await f.call(imagePath, original);
    expect(replayed.status).toBe(202);
    expect(await replayed.json()).toEqual(job);
    const changed = await f.call(imagePath, {
      ...original,
      parameters: { ...parameters, ...(ark ? { size: '2K' } : { n: 1 }) },
    });
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ error: { code: 'REQUEST_CONFLICT' } });
    const submit = ark ? f.transport : f.asyncTransport.submit;
    expect(submit).toHaveBeenCalledOnce();

    const newRequest = await f.call(imagePath, { requestId: randomUUID(), ...snapshot });
    expect(newRequest.status, await newRequest.clone().text()).toBe(202);
    const nextJob = await newRequest.json();
    expect(nextJob.jobId).not.toBe(jobId);
    expect(nextJob.requestedCount).toBe(1);
    await f.completed(nextJob.jobId);
    expect(submit).toHaveBeenCalledTimes(2);
    if (ark) {
      const [url, options] = f.transport.mock.calls[1]!;
      expect(url).toBe('https://api.onelinkai.cloud/volc/api/v3/images/generations');
      expect(JSON.parse(String(options?.body))).toMatchObject({
        size: '2K',
        image: 'data:image/png;base64,' + f.bytes.toString('base64'),
      });
      await f.provider.importRoutes([
        {
          ...route,
          paramSpec: { ...route.paramSpec, allowedSizes: ['3K'] },
          requestDefaults: { ...route.requestDefaults, defaultSize: '3K' },
        },
      ]);
      expect(await modelParameters()).toMatchObject({
        allowedSizes: ['3K'],
        defaultSize: '3K',
      });
      expect(
        (await f.provider.listImageModels(f.actor)).find((item) => item.modelId === modelId)
          ?.defaultSize,
      ).toBe('3K');
      const stale = await f.call(imagePath, { requestId: randomUUID(), ...snapshot });
      expect(stale.status).toBe(400);
      expect(await stale.json()).toMatchObject({ error: { code: 'IMAGE_INPUT_INVALID' } });
      expect(await f.call(imagePath, original).then((res) => res.json())).toEqual(job);

      const implicitParameters = { prompt: 'use the updated default size' };
      const implicit = await f.call(imagePath, {
        requestId: randomUUID(),
        modelRef: f.asyncModelRef,
        parameters: implicitParameters,
      });
      expect(implicit.status, await implicit.clone().text()).toBe(202);
      const implicitJob = await f.completed((await implicit.json()).jobId);
      const historyItems = (await f.call(imageHistory).then((res) => res.json())) as {
        items: { taskId: string; sourceSnapshot: { modelRef: string; parameters: unknown } }[];
      };
      const implicitSnapshot = historyItems.items.find(
        (item) => item.taskId === implicitJob.jobId,
      )!.sourceSnapshot;
      expect(implicitSnapshot).toEqual({
        modelRef: f.asyncModelRef,
        parameters: { ...implicitParameters, size: '3K', n: 1 },
      });
      const { rows: implicitRows } = await f.pool.query(
        `SELECT command->'input' AS input, route_snapshot FROM mio_image_jobs WHERE id=$1`,
        [implicitJob.jobId],
      );
      expect(implicitRows[0]).toMatchObject({
        input: { size: '3K' },
        route_snapshot: { requestDefaults: { defaultSize: '3K' } },
      });
      expect(f.transport).toHaveBeenCalledTimes(3);
      expect(JSON.parse(String(f.transport.mock.calls[2]![1]?.body))).toMatchObject({ size: '3K' });
    } else {
      expect(f.asyncTransport.submit.mock.calls[1]![0]).not.toHaveProperty('n');
      const tooMany = await f.call(imagePath, {
        requestId: randomUUID(),
        modelRef: snapshot.modelRef,
        parameters: { ...snapshot.parameters, n: 2 },
      });
      expect(tooMany.status).toBe(400);
      expect(await tooMany.json()).toMatchObject({
        error: { code: 'IMAGE_INPUT_INVALID', message: '当前图片模型仅支持单次生成 1 张图片' },
      });
      if (declaredMaxN === 2) {
        await expect(
          f.generation.createImage(
            f.actor,
            randomUUID(),
            f.asyncModelRef,
            { prompt: 'explicit count remains disallowed internally', n: 1 },
            { signal: new AbortController().signal },
          ),
        ).rejects.toMatchObject({ status: 400, code: 'IMAGE_INPUT_INVALID' });
      }
      expect(submit).toHaveBeenCalledTimes(2);
    }
  },
  20000,
);

it('rejects incompatible owned references before HEAD but conceals missing and foreign assets', async () => {
  const f = await fixture();
  const route = findFixtureRoute('gpt-image-2', 'image.generate');
  const restrictTo = async (contentType: string) => {
    await f.provider.importRoutes([
      { ...route, paramSpec: { ...route.paramSpec, allowedInputImageTypes: [contentType] } },
    ]);
    const catalog = (await (await f.call(modelsPath)).json()) as {
      items: { modelRef: string; image?: { parameters: ImageParameterView } }[];
    };
    const model = catalog.items.find((item) => item.modelRef === f.modelRef);
    expect(model?.image?.parameters.allowedInputImageTypes).toEqual([contentType]);
  };
  await restrictTo('image/png');
  const png = await f.addImageSource();
  const webp = await f.addImageSource(await sharp(f.bytes).webp().toBuffer(), 'image/webp');
  const gif = randomUUID(),
    foreign = randomUUID();
  for (const [id, owner] of [
    [gif, f.actor.userId],
    [foreign, 'other'],
  ] as const)
    await f.pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
       VALUES($1,$2,'source.gif','image/gif',64,$3,$4,'ready',now())`,
      [id, owner, 'mio/staging/' + id, `mio/raw/${id}/${randomUUID()}`],
    );
  const body = (imageAssetIds: string[]) => ({
    requestId: randomUUID(),
    modelRef: f.modelRef,
    parameters: { prompt: 'keep the source', imageAssetIds },
  });
  for (const [ids, status, code] of [
    [[png.assetId, webp.assetId], 400, 'IMAGE_INPUT_INVALID'],
    [[gif], 400, 'IMAGE_INPUT_INVALID'],
    [[foreign], 404, 'ASSET_NOT_FOUND'],
    [[randomUUID()], 404, 'ASSET_NOT_FOUND'],
  ] as const) {
    const response = await f.call(imagePath, body([...ids]));
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({
      error: { code, message: status === 400 ? '参考图片格式不受当前模型支持' : code },
    });
  }
  expect(f.objects.head).not.toHaveBeenCalled();
  expect(f.transport).not.toHaveBeenCalled();
  expect((await f.pool.query('SELECT 1 FROM mio_image_jobs')).rowCount).toBe(0);

  const request = body([png.assetId]);
  const accepted = await f.call(imagePath, request);
  expect(accepted.status).toBe(202);
  const job = await f.completed((await accepted.json()).jobId);
  await restrictTo('image/webp');
  expect(await (await f.call(imagePath, request)).json()).toEqual(job);
  expect((await f.call(imagePath, body([png.assetId]))).status).toBe(400);
  expect(f.transport).toHaveBeenCalledOnce();
  expect(await f.submit(body([webp.assetId]).parameters)).toMatchObject({ status: 'completed' });
});

it('keeps protocol fields out of new workbench requests and performs no provider or asset work', async () => {
  const f = await fixture();
  const provider = vi.spyOn(f.provider, 'snapshotImage');
  const imageInputs = vi.spyOn(f.store, 'imageInputs');
  const assetId = randomUUID();
  for (const extra of [
    { async: true },
    { operation: 'edit' },
    { quality: 'high' },
    { background: 'auto' },
    { moderation: 'auto' },
    { output_format: 'png' },
    { output_compression: 75 },
    { maskAssetId: assetId },
    { maskMode: 'erase' },
    { maskMode: 'inpaint', maskAssetId: assetId },
    { sceneRouting: { mask: { assetId }, resolvedErasePrompt: 'forged' } },
    { input_fidelity: 'high' },
    { imageAssetId: assetId },
    { geometry: { left: 16, top: 0, right: 0, bottom: 0 } },
    { user: 'legacy' },
    { unexpected: false },
  ]) {
    const response = await f.call(imagePath, {
      requestId: randomUUID(),
      modelRef: f.modelRef,
      parameters: { prompt: 'closed request', ...extra },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: 'IMAGE_INPUT_INVALID', message: 'IMAGE_INPUT_INVALID' },
    });
  }
  expect(provider).not.toHaveBeenCalled();
  expect(imageInputs).not.toHaveBeenCalled();
  expect(f.objects.head).not.toHaveBeenCalled();
  expect(f.transport).not.toHaveBeenCalled();
  expect((await f.pool.query('SELECT 1 FROM mio_image_jobs')).rowCount).toBe(0);
});

it('automatically submits and polls Kling references with the saved query bounds', async () => {
  const f = await fixture('image-kling-v3', true);
  const reference = await f.upload();
  f.transport
    .mockResolvedValueOnce(Response.json({ code: 0, data: { task_id: 'workbench-kling' } }))
    .mockResolvedValueOnce(
      Response.json({
        code: 0,
        data: {
          task_id: 'workbench-kling',
          task_status: 'succeed',
          task_result: { images: [{ url: 'https://fixture.invalid/kling.png' }] },
        },
      }),
    )
    .mockResolvedValueOnce(
      new Response(new Uint8Array(f.bytes), { headers: { 'content-type': 'image/png' } }),
    );
  const issuedAt = Date.now();
  const accepted = await f.call(imagePath, {
    requestId: randomUUID(),
    modelRef: f.asyncModelRef,
    parameters: {
      prompt: 'keep this reference',
      aspect_ratio: '16:9',
      imageAssetIds: [reference.assetId],
    },
  });
  expect(accepted.status, await accepted.clone().text()).toBe(202);
  const job = await f.completed((await accepted.json()).jobId);
  const { rows } = await f.pool.query('SELECT command, admitted FROM mio_image_jobs WHERE id=$1', [
    job.jobId,
  ]);
  expect(rows[0].admitted).toMatchObject({
    operation: 'image.generate',
    async: { operations: ['generate'], maxQueries: 16, maxAgeSeconds: 3600 },
  });
  expect(rows[0].command.input).toMatchObject({ operation: 'generate', async: true });
  expect(rows[0].command.expiresAt).toBeGreaterThanOrEqual(issuedAt + 3_600_000);
  expect(rows[0].command.expiresAt).toBeLessThanOrEqual(Date.now() + 3_600_000);
  expect(f.transport.mock.calls.map(([url, options]) => [String(url), options?.method])).toEqual([
    ['https://api.onelinkai.cloud/kling/v1/images/generations', 'POST'],
    ['https://api.onelinkai.cloud/kling/v1/images/generations/workbench-kling', 'GET'],
    ['https://fixture.invalid/kling.png', 'GET'],
  ]);
  expect(JSON.parse(String(f.transport.mock.calls[0]![1]?.body))).toEqual({
    model_name: 'image-kling-v3',
    prompt: 'keep this reference',
    n: 1,
    aspect_ratio: '16:9',
    image: f.bytes.toString('base64'),
  });
}, 15000);

it('explains scene source, tier and geometry problems but keeps bad identifiers and shapes private', async () => {
  const f = await fixture();
  const sceneKey = 'image.smart_upscale';
  const outpaint = 'image.outpaint';
  const imageAssetId = randomUUID();
  for (const [scene, extra, message] of [
    [sceneKey, { size: '2K' }, '当前场景需要选择 1 张原图'],
    [sceneKey, { imageAssetId, size: '8K' }, '智能超清仅支持指定分辨率档位'],
    [sceneKey, { imageAssetId: 'bad-id', size: '2K' }, 'IMAGE_INPUT_INVALID'],
    [outpaint, { geometry: { left: 1, right: 0, top: 0, bottom: 0 } }, '当前场景需要选择 1 张原图'],
    [
      outpaint,
      { imageAssetId, geometry: { left: -1, right: 0, top: 0, bottom: 0 } },
      '当前图片模型不支持扩图或扩图边距设置无效',
    ],
    [
      outpaint,
      { imageAssetId, geometry: { left: '1', right: 0, top: 0, bottom: 0 } },
      'IMAGE_INPUT_INVALID',
    ],
  ] as const) {
    const response = await f.call(imagePath, {
      requestId: randomUUID(),
      sceneKey: scene,
      parameters: { prompt: 'fixture', ...extra },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: 'IMAGE_INPUT_INVALID', message },
    });
  }
  expect(f.objects.head).not.toHaveBeenCalled();
  expect(f.transport).not.toHaveBeenCalled();
});

it('rejects unencodable scenes without a job and sends geometry after switching to ordinary OpenAI', async () => {
  const f = await fixture(undefined, true);
  const sceneKey = 'image.outpaint';
  const upscale = 'image.smart_upscale';
  const { assetId } = await f.upload();
  const geometry = { left: 1, top: 0, right: 0, bottom: 1 };
  const parameters = { prompt: '延伸背景', imageAssetId: assetId, geometry };
  const body = { requestId: randomUUID(), sceneKey, parameters };
  const routes = ['doubao-seedream-4.5', 'image-vidu-q2'].map((id) => {
    const route = findFixtureRoute(id, 'image.generate');
    return {
      ...route,
      paramSpec: {
        ...route.paramSpec,
        supportedOperations: ['generate', 'outpaint'],
        allowOutpaintGeometry: true,
      },
    };
  });
  await bindImageSceneFixture(f.pool, f.provider, sceneKey, routes);
  await bindImageSceneFixture(f.pool, f.provider, upscale, [makeKlingExpandRoute('expand-only')]);
  const listing = await f.call(modelsPath);
  expect((await listing.json()).scenes).toMatchObject({
    [sceneKey]: { available: true },
    [upscale]: { available: true, supportedSizes: ['2K', '3K', '4K'] },
  });
  for (const request of [
    body,
    {
      requestId: randomUUID(),
      sceneKey: upscale,
      parameters: { prompt: '放大', imageAssetId: assetId, size: '2K' },
    },
  ]) {
    const rejected = await f.call(imagePath, request);
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({ error: { code: 'IMAGE_OPERATION_UNSUPPORTED' } });
  }
  expect((await f.pool.query('SELECT id FROM mio_image_jobs')).rows).toEqual([]);
  expect(f.transport).not.toHaveBeenCalled();

  const gpt = findFixtureRoute('gpt-image-2', 'image.generate');
  const rawModelId = routes[1]!.rawModelId;
  await f.provider.importRoutes([
    {
      ...gpt,
      rawModelId,
      editPath: null,
      paramSpec: {
        ...gpt.paramSpec,
        supportedOperations: ['generate'],
        maxReferenceImages: 0,
        allowedInputImageTypes: [],
        allowMaskPng: false,
      },
    },
  ]);
  const accepted = await f.call(imagePath, body);
  expect(accepted.status, await accepted.clone().text()).toBe(202);
  await f.completed((await accepted.json()).jobId);
  expect(f.transport).toHaveBeenCalledOnce();
  const [url, options] = f.transport.mock.calls[0]!;
  expect(new URL(String(url)).pathname).toBe('/v1/images/edits');
  const form = options?.body as FormData;
  expect(form.get('model')).toBe(rawModelId);
  expect(JSON.parse(String(form.get('geometry')))).toEqual(geometry);
  expect(Buffer.from(await (form.get('image') as File).arrayBuffer())).toEqual(f.bytes);
});

it('checks the workbench edit area before admitting outpaint and keeps the internal prompt out of history', async () => {
  const f = await fixture();
  const sceneKey = 'image.outpaint';
  const route = findFixtureRoute('gpt-image-2', 'image.generate');
  await bindImageSceneFixture(f.pool, f.provider, sceneKey, [
    { ...route, rawModelId: 'workbench-edit-extend' },
  ]);
  const source = await f.upload();
  const extend = (left: number) =>
    f.generation.createImage(
      f.actor,
      randomUUID(),
      { kind: 'scene', sceneKey },
      {
        prompt: '向画面左侧自然延伸',
        imageAssetId: source.assetId,
        geometry: { left, right: 0, top: 0, bottom: 0 },
      },
      { editPrompt: '' },
    );
  vi.mocked(f.objects.readImage!).mockRejectedValueOnce(
    Object.assign(new Error('changed'), { statusCode: 412 }),
  );
  await expect(extend(6)).rejects.toMatchObject({ status: 409, code: 'ASSET_SOURCE_CHANGED' });
  await expect(extend(7)).rejects.toMatchObject({
    status: 400,
    code: 'IMAGE_INPUT_INVALID',
    publicMessage: expect.stringContaining('3 倍'),
  });
  expect((await f.pool.query('SELECT id FROM mio_image_jobs')).rows).toEqual([]);
  expect(f.transport).not.toHaveBeenCalled();
  const { jobId } = await extend(6);
  await f.completed(jobId);
  expect((f.transport.mock.calls[0]![1]?.body as FormData).get('prompt')).toBe(
    '向画面左侧自然延伸',
  );
  const history = await (await f.call(imageHistory)).json();
  expect(history.items).toMatchObject([
    {
      taskId: jobId,
      displayPrompt: null,
      sourceSnapshot: { sceneKey, parameters: { prompt: '', imageAssetIds: [source.assetId] } },
    },
  ]);
  expect(JSON.stringify(history)).not.toContain('向画面左侧自然延伸');
});

it('admits one outpaint source, falls back on a definite rejection, and replays the frozen request', async () => {
  const f = await fixture(undefined, true);
  const sceneKey = 'image.outpaint';
  const source = await f.upload();
  const geometry = { left: 3, top: 0, right: 0, bottom: 1 };
  const parameters = { prompt: '延伸背景', imageAssetIds: [source.assetId], geometry };
  const body = { requestId: randomUUID(), sceneKey, parameters };
  for (const invalid of [
    { ...body, modelRef: f.modelRef },
    { ...body, modelRef: null },
    ...[
      { prompt: '' },
      { prompt: 'x'.repeat(32_001) },
      { imageAssetIds: [] },
      { imageAssetIds: ['invalid'] },
      { imageAssetIds: [source.assetId, randomUUID()] },
      { imageAssetId: source.assetId },
      { geometry: undefined },
      { geometry: { ...geometry, left: -1 } },
      { maskAssetId: source.assetId },
      { size: '2K' },
      { aspect_ratio: '16:9' },
      { async: true },
      { n: 1 },
      { operation: 'generate' },
      { extra: 1 },
    ].map((extra) => ({ ...body, parameters: { ...parameters, ...extra } })),
  ]) {
    const rejected = await f.call(imagePath, invalid);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: { code: 'IMAGE_INPUT_INVALID' } });
  }
  const unavailable = await f.call(imagePath, body);
  expect(unavailable.status).toBe(409);
  expect(await unavailable.json()).toMatchObject({ error: { code: 'SCENE_NOT_ENABLED' } });
  expect((await f.pool.query('SELECT id FROM mio_image_jobs')).rows).toEqual([]);
  expect(f.transport).not.toHaveBeenCalled();

  const primary = makeKlingExpandRoute('workbench-expand-primary');
  const backup = {
    ...findFixtureRoute('image-kling-v3-omni', 'image.generate'),
    rawModelId: 'workbench-expand-backup',
  };
  await bindImageSceneFixture(f.pool, f.provider, sceneKey, [primary, backup]);
  const taskId = 'fixture-expand';
  const resultUrl = 'https://fixture.invalid/expand.png';
  f.transport
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { task_id: taskId } }))
    .mockResolvedValueOnce(
      Response.json({
        code: 0,
        data: {
          task_id: taskId,
          task_status: 'succeed',
          task_result: { images: [{ url: resultUrl }] },
        },
      }),
    )
    .mockResolvedValueOnce(new Response(new Uint8Array(f.bytes)));
  const accepted = await f.call(imagePath, body);
  expect(accepted.status, await accepted.clone().text()).toBe(202);
  const completed = await f.completed((await accepted.json()).jobId);
  expect(completed).toMatchObject({ requestedCount: 1, outputs: [{ index: 0 }] });
  const endpoint = 'https://api.onelinkai.cloud' + primary.submitPath;
  expect(f.transport.mock.calls.map(([url, options]) => [String(url), options?.method])).toEqual([
    [endpoint, 'POST'],
    [endpoint, 'POST'],
    [endpoint + '/' + taskId, 'GET'],
    [resultUrl, 'GET'],
  ]);
  for (const [index, route] of [primary, backup].entries()) {
    expect(JSON.parse(String(f.transport.mock.calls[index]![1]?.body))).toEqual({
      model_name: route.rawModelId,
      prompt: parameters.prompt,
      n: 1,
      image: f.bytes.toString('base64'),
      left_expansion_ratio: 1,
      right_expansion_ratio: 0,
      up_expansion_ratio: 0,
      down_expansion_ratio: 0.5,
    });
  }
  const { rows } = await f.pool.query('SELECT command,admitted FROM mio_image_jobs WHERE id=$1', [
    completed.jobId,
  ]);
  expect(rows[0]).toMatchObject({
    command: {
      input: { operation: 'outpaint', async: true, geometry },
      sceneRouting: { sceneKey, candidateIndex: 1 },
      route: {
        submitPath: primary.submitPath,
        queryPathTemplate: primary.queryPathTemplate,
        editPath: null,
        requestDefaults: { referenceFormat: 'image' },
        paramSpec: {
          supportedOperations: ['outpaint'],
          maxReferenceImages: 1,
          allowGenerateReferences: false,
          allowMaskPng: false,
          allowOutpaintGeometry: true,
          allowedSizes: null,
          resolutionSizeMap: null,
          allowedAspectRatios: [],
        },
      },
    },
    admitted: {
      modelId: backup.rawModelId,
      operation: 'image.outpaint',
      async: { operations: ['outpaint'], maxQueries: 16, maxAgeSeconds: 3600 },
    },
  });

  f.transport.mockResolvedValueOnce(new Response(null, { status: 503 }));
  const uncertain = await f.call(imagePath, {
    ...body,
    requestId: randomUUID(),
    parameters: { prompt: parameters.prompt, imageAssetId: source.assetId, geometry },
  });
  expect(uncertain.status, await uncertain.clone().text()).toBe(202);
  const unknownJob = await uncertain.json();
  await expect
    .poll(() => f.generation.getImage(f.actor, unknownJob.jobId))
    .toMatchObject({
      status: 'unknown',
      errorCode: 'IMAGE_SUBMISSION_UNKNOWN',
    });
  await f.pool.query('UPDATE mio_provider_scene_bindings SET enabled=false WHERE scene_key=$1', [
    sceneKey,
  ]);
  const replay = await f.call(imagePath, body);
  expect(replay.status).toBe(202);
  expect(await replay.json()).toEqual(completed);
  expect(f.transport).toHaveBeenCalledTimes(5);
}, 15000);

it.each(['purges', 'empty', 'expiry'] as const)(
  'releases history_input in the %s transition and physically collects the unreferenced raw upload',
  async (purge) => {
    const f = await fixture();
    const input = await f.upload();
    const inputSize = f.bytes.length;
    await f.submit({ prompt: 'reference', imageAssetIds: [input.assetId] });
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
    const exact = {
      assetId: input.assetId,
      ownerId: f.actor.userId,
      exactObjectKeys: [input.key, `mio/thumbnails/${input.assetId}.webp`],
    };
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
    expect(f.stored.has(`mio/thumbnails/${input.assetId}.webp`)).toBe(false);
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

it('defaults an OpenAI tier to square only when its map provides that ratio', async () => {
  const f = await fixture();
  const route = findFixtureRoute('gpt-image-2', 'image.generate');
  await f.provider.importRoutes([
    {
      ...route,
      paramSpec: {
        ...route.paramSpec,
        allowedSizes: ['2K', '4K'],
        allowedAspectRatios: ['1:1', '16:9'],
        resolutionSizeMap: {
          '2K': { '1:1': '2048x2048' },
          '4K': { '16:9': '3840x2160' },
        },
      },
    },
  ]);

  const missingRatio = await f.call(imagePath, {
    modelRef: f.modelRef,
    requestId: randomUUID(),
    parameters: { prompt: 'missing square mapping', size: '4K' },
  });
  expect(missingRatio.status).toBe(400);
  expect(await missingRatio.json()).toMatchObject({
    error: { code: 'IMAGE_INPUT_INVALID', message: '当前图片模型不支持该分辨率与比例组合' },
  });
  expect(f.transport).not.toHaveBeenCalled();

  const parameters = { prompt: 'default square', size: '2K' };
  const job = await f.submit(parameters);
  expect(job.status).toBe('completed');
  expect(f.transport).toHaveBeenCalledTimes(1);
  const [url, request] = f.transport.mock.calls[0]!;
  expect(url).toBe('https://api.onelinkai.cloud/v1/images/generations');
  const upstream = JSON.parse(String(request?.body));
  expect(upstream.size).toBe('2048x2048');
  expect(upstream).not.toHaveProperty('aspect_ratio');

  const frozen = { ...parameters, aspect_ratio: '1:1' };
  const { rows } = await f.pool.query(
    "SELECT command->'input' AS input FROM mio_image_jobs WHERE id=$1",
    [job.jobId],
  );
  expect(rows).toEqual([{ input: expect.objectContaining(frozen) }]);
  const history = await f.call(imageHistory);
  expect(history.status).toBe(200);
  const { items } = (await history.json()) as { items: unknown[] };
  expect(items).toEqual([
    expect.objectContaining({
      taskId: job.jobId,
      sourceSnapshot: { modelRef: f.modelRef, parameters: { ...frozen, n: 1 } },
    }),
  ]);
}, 20000);

it('resolves OpenAI resolutionSizeMap across edit/defaultSize while preserving semantic tier+ratio in sourceSnapshot', async () => {
  const f = await fixture();
  const route = findFixtureRoute('gpt-image-2', 'image.generate');
  const matrix = {
    '1K': { '1:1': '1024x1024', '16:9': '1408x800' },
    '2K': { '1:1': '2048x2048', '16:9': '2560x1440' },
  };
  await f.provider.importRoutes([
    {
      ...route,
      paramSpec: {
        ...route.paramSpec,
        allowedSizes: ['1K', '2K'],
        allowedAspectRatios: ['1:1', '16:9'],
        resolutionSizeMap: matrix,
      },
      requestDefaults: { ...route.requestDefaults, defaultSize: '2K' },
    },
  ]);

  const catalog = (await f.call(modelsPath).then((r) => r.json())) as {
    items: { modelRef: string; image?: { parameters: ImageParameterView } }[];
  };
  const params = catalog.items.find((item) => item.modelRef === f.modelRef)!.image!.parameters;
  expect(params).toEqual({
    allowedAspectRatios: ['1:1', '16:9'],
    allowedSizes: ['1K', '2K'],
    defaultSize: '2K',
    maxN: 10,
    maxReferenceImages: 16,
    allowedInputImageTypes: ['image/jpeg', 'image/png', 'image/webp'],
  });

  const ref = await f.upload();
  const editJob = await f.submit({
    prompt: 'mapped edit',
    imageAssetIds: [ref.assetId],
    size: '2K',
    aspect_ratio: '16:9',
  });
  expect(editJob.status).toBe('completed');
  const [editUrl, editCall] = f.transport.mock.calls[0]!;
  expect(editUrl).toBe('https://api.onelinkai.cloud/v1/images/edits');
  const editBody = editCall?.body as FormData;
  expect(editBody.get('size')).toBe('2560x1440');
  expect(editBody.get('aspect_ratio')).toBeNull();

  const genJob = await f.submit({
    prompt: 'default tier generate',
    aspect_ratio: '16:9',
    imageAssetIds: [],
  });
  expect(genJob.status).toBe('completed');
  const genBody = JSON.parse(String(f.transport.mock.calls[1]![1]?.body)) as Record<
    string,
    unknown
  >;
  expect(genBody.size).toBe('2560x1440');
  expect(genBody).not.toHaveProperty('aspect_ratio');

  const { items } = (await f.call(imageHistory).then((r) => r.json())) as {
    items: { taskId: string; sourceSnapshot: { parameters: Record<string, unknown> } }[];
  };
  const editSnapshot = items.find((i) => i.taskId === editJob.jobId)!.sourceSnapshot.parameters;
  expect(editSnapshot).toEqual({
    prompt: 'mapped edit',
    size: '2K',
    aspect_ratio: '16:9',
    n: 1,
    imageAssetIds: [ref.assetId],
  });
  const genSnapshot = items.find((i) => i.taskId === genJob.jobId)!.sourceSnapshot.parameters;
  expect(genSnapshot).toEqual({
    prompt: 'default tier generate',
    size: '2K',
    aspect_ratio: '16:9',
    n: 1,
  });

  const shot = await f.generation.createBusinessImage(
    f.actor,
    randomUUID(),
    f.modelRef,
    {
      prompt: 'PRIVATE_SHOT_PROMPT',
      operation: 'generate',
      aspect_ratio: '16:9',
      imageAssetIds: [ref.assetId],
    },
    {
      displayPrompt: '远景',
      sourceLabel: '分镜生图',
      context: { projectId: randomUUID(), contextType: 'drama_shot', contextId: randomUUID() },
      sourceSnapshot: { shotNumber: 3 },
    },
  );
  await f.completed(shot.jobId);
  const all = await f.call(historyPath).then((r) => r.json());
  const history = all.items.find((item: { taskId: string }) => item.taskId === shot.jobId);
  expect(history.displayPrompt).toBe('远景');
  expect(history.sourceSnapshot).toEqual({
    shotNumber: 3,
    modelRef: f.modelRef,
    parameters: { n: 1, size: '2K', aspect_ratio: '16:9' },
  });
}, 20000);
