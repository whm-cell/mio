import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { probeVideoFile } from '../../compute/src/adapters/media.ts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { createAssetStore } from '../../src/assets/store.ts';
import { createProviderBridge } from '../../src/custom-providers/bridge/index.ts';
import { createCustomProviderStore } from '../../src/custom-providers/storage/index.ts';
import { writeCustomProviderPolicy } from '../../src/custom-providers/storage/policy.ts';
import { customProviderSchemaSQL } from '../../src/custom-providers/storage/schema.ts';
import { customVideoTemplates } from '../../src/custom-providers/templates/video.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import type { VideoExecution } from '../../src/generations/video/execution.ts';
import { createVideoGenerationHandler } from '../../src/generations/video/http.ts';
import { createVideoInputResolver } from '../../src/generations/video/inputs.ts';
import { createVideoMaterializer } from '../../src/generations/video/media.ts';
import type { VideoProbe } from '../../src/generations/video/media.ts';
import { createVideoRunner } from '../../src/generations/video/runner.ts';
import type { VideoTransports } from '../../src/generations/video/runner.ts';
import { createVideoGenerationService } from '../../src/generations/video/service.ts';
import { VideoGenerationStore } from '../../src/generations/video/store.ts';
import { VideoSubmissionReceipts } from '../../src/generations/video/submission-receipts.ts';
import { createVideoProtocol } from '../../src/integrations/onelink/video/index.ts';
import type { withPublicHttps } from '../../src/integrations/onelink/public-https.ts';
import type { CustomProviderAuthMode } from '../../src/providers/contracts.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { authDatabase } from '../support/auth-database.ts';
import { document, node, serveCanvas } from '../canvas/fixture.ts';
import { listenLoopback } from '../support/http-server.ts';
import { writeVideoProbeFixture } from '../support/video-probe-fixtures.ts';
import { imageSupplier } from './image-supplier.ts';
import { legacyVideoRouteEntries } from '../../scripts/service/legacy-video-routes.ts';
import { videoRequestHash } from '../../src/generations/video/contracts.ts';

type Template = (typeof customVideoTemplates)[number];
const clientFetch = fetch;

async function fixture() {
  const cleanups: (() => Promise<unknown>)[] = [];
  const stop = new AbortController();
  onTestFinished(async () => {
    stop.abort();
    try {
      for (const close of cleanups.reverse()) await close();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  const unexpected = vi
    .fn<typeof fetch>()
    .mockRejectedValue(new Error('unexpected OneLink or external fetch'));
  vi.stubGlobal('fetch', unexpected);
  const db = await authDatabase();
  cleanups.push(db.close);
  const pool = new Pool({ connectionString: db.url });
  cleanups.push(() => pool.end());
  for (const sql of [
    providerSchemaSQL,
    customProviderSchemaSQL,
    assetSchemaSQL,
    generationSchemaSQL,
  ])
    await pool.query(sql);
  const config = {
    databaseURL: db.url,
    masterKey: randomBytes(32),
    masterKeyId: 'custom-video-execution',
    catalogWhitelist: true,
  };
  const providerStore = await createProviderStore(config);
  const onelink = createProviderService(providerStore, config, unexpected, true);
  cleanups.push(onelink.close);
  const custom = await createCustomProviderStore(config);
  cleanups.push(() => custom.close());
  const bridge = createProviderBridge(onelink, providerStore, custom, true, true);
  const actor = { userId: randomUUID(), sessionId: 'custom-video-execution' };
  const assets = await createAssetStore(db.url);
  cleanups.push(() => assets.close());
  const store = new VideoGenerationStore(pool);
  const execution = store.executorStore();
  await execution.startExecutor(() => {});
  cleanups.push(() => execution.close());
  const directory = await mkdtemp(join(tmpdir(), 'mio-custom-video-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const bytes = await readFile(writeVideoProbeFixture(directory, 'mp4'));
  const objectsData = new Map<
    string,
    { bytes: Buffer; etag: string; sha256: string; contentType: string }
  >();
  const objects = {
    uploadUrl: vi.fn(),
    downloadUrl: vi.fn(),
    materialUrl: vi.fn<NonNullable<AssetObjectStore['materialUrl']>>(),
    readPrefix: vi.fn<NonNullable<AssetObjectStore['readPrefix']>>(),
    delete: vi.fn(async (key: string) => {
      objectsData.delete(key);
    }),
    head: vi.fn<AssetObjectStore['head']>(async (key) => {
      const value = objectsData.get(key);
      if (!value) throw Object.assign(new Error('missing fixture object'), { statusCode: 404 });
      return {
        size: value.bytes.length,
        etag: value.etag,
        sha256: value.sha256,
        contentType: value.contentType,
      };
    }),
    copy: vi.fn<AssetObjectStore['copy']>(async (source, target, etag, acl) => {
      const value = objectsData.get(source);
      if (!value || value.etag !== etag || acl !== 'private')
        throw new Error('unexpected fixture copy');
      objectsData.set(target, { ...value, etag: 'raw-' + etag });
      return { etag: 'raw-' + etag };
    }),
    putVideo: vi.fn<NonNullable<AssetObjectStore['putVideo']>>(
      async (key, source, sizeBytes, sha256) => {
        const chunks: Buffer[] = [];
        for await (const chunk of source) chunks.push(Buffer.from(chunk));
        const received = Buffer.concat(chunks);
        expect(received).toEqual(bytes);
        expect(received.length).toBe(sizeBytes);
        expect(createHash('sha256').update(received).digest('hex')).toBe(sha256);
        const etag = 'staging-' + sha256.slice(0, 16);
        const contentType = 'video/mp4';
        objectsData.set(key, { bytes: received, etag, sha256, contentType });
        return { key, etag, sha256, sizeBytes, contentType };
      },
    ),
  } satisfies AssetObjectStore;
  const probe = vi.fn<VideoProbe>(async ({ source }, signal) => {
    const received = objectsData.get(source.stagingKey);
    expect(received?.bytes).toEqual(bytes);
    const path = join(directory, 'worker-' + randomUUID() + '.mp4');
    await writeFile(path, received!.bytes);
    try {
      return await probeVideoFile(path, signal);
    } finally {
      await rm(path);
    }
  });
  let downloadReply: (url: URL) => Response | Promise<Response> = () => new Response(bytes);
  const downloaded = vi.fn<(url: string) => void>();
  const download: typeof withPublicHttps = async (url, signal, consume) => {
    signal.throwIfAborted();
    expect(url.origin).toBe('https://media.fixture');
    downloaded(url.href);
    return consume(await downloadReply(url));
  };
  const materialize = await createVideoMaterializer(objects, directory, probe, download);
  const inputs = createVideoInputResolver(assets, objects);
  const receipts = new VideoSubmissionReceipts(directory);
  cleanups.push(() => receipts.close());
  const transports: VideoTransports = {
    protocol: createVideoProtocol,
    references: (row, signal) =>
      inputs.resolve(row.owner_id, row.command.inputSnapshot, signal, row.command.inputObjects),
  };
  const run = createVideoRunner(
    execution,
    () => bridge,
    materialize,
    stop.signal,
    transports,
    receipts,
  );
  const service = createVideoGenerationService(
    store,
    () => bridge,
    { wake: vi.fn(), signal: stop.signal },
    inputs.inspect,
  );
  cleanups.push(service.close);
  const policy = async (enabled: boolean, allowLoopback = true) => {
    const { revision } = await custom.policy();
    await writeCustomProviderPolicy(pool, {
      enabled,
      allowLoopback,
      expectedRevision: revision,
      updatedBy: 'video-test',
    });
  };
  await policy(true);
  const add = async (
    template: Template,
    baseUrl: string,
    authMode: CustomProviderAuthMode = 'bearer',
    rawModelId = 'vendor/native-model',
  ) => {
    const card = await custom.createProvider(actor.userId, {
      displayName: template.name,
      baseUrl,
      authMode,
      defaultProtocol: 'openai-chat',
      apiKey: 'fixture-video-key',
    });
    const { model } = await custom.createModel(actor.userId, card.id, {
      rawModelId,
      usage: 'video',
      driver: template.driver,
      operation: template.operation,
      submitPath: template.submitPath,
    });
    return { card, model };
  };
  const create = (modelRef: string, requestId = randomUUID()) =>
    service.createFromTool(actor, {
      requestId,
      modelRef,
      parameters: { mode: 'text_to_video', prompt: 'A small offline movie', durationSeconds: 8 },
    });
  const next = () =>
    vi.waitFor(
      async () => {
        const row = await execution.claim();
        expect(row).toBeDefined();
        return row!;
      },
      { timeout: 10000, interval: 50 },
    );
  return {
    databaseURL: db.url,
    bytes,
    pool,
    actor,
    custom,
    bridge,
    onelink,
    providerStore,
    store,
    service,
    execution,
    receipts,
    objects,
    objectsData,
    probe,
    unexpected,
    downloaded,
    transports,
    policy,
    add,
    create,
    next,
    run,
    setDownload: (reply: typeof downloadReply) => {
      downloadReply = reply;
    },
    read: async (id: string) =>
      (
        await pool.query<Pick<VideoExecution, 'admitted' | 'snapshot' | 'checkpoint'>>(
          'SELECT j.admitted,e.snapshot,e.checkpoint FROM mio_video_jobs j JOIN mio_video_executions e ON e.job_id=j.id WHERE j.id=$1',
          [id],
        )
      ).rows[0]!,
  };
}

async function supplier(
  template: Template,
  resultUrl: (attempt: number) => string = () => 'https://media.fixture/output.mp4',
  status = 200,
) {
  let queries = 0;
  return imageSupplier((request) => {
    if (request.method === 'POST')
      return {
        status,
        json:
          template.driver === 'kling-videos'
            ? { code: 0, data: { task_id: 'task-1' } }
            : template.driver === 'veo-videos'
              ? { name: 'operations/task-1' }
              : { id: 'task-1' },
      };
    const url = resultUrl(++queries);
    return {
      json:
        template.driver === 'volcengine-ark-videos'
          ? { id: 'task-1', status: 'succeeded', content: { video_url: url } }
          : template.driver === 'kling-videos'
            ? {
                code: 0,
                data: {
                  task_id: 'task-1',
                  task_status: 'succeed',
                  task_result: { videos: [{ url }] },
                },
              }
            : template.driver === 'vidu-videos'
              ? { task_id: 'task-1', state: 'success', creations: [{ url }] }
              : { done: true, response: { generatedVideos: [{ video: { uri: url } }] } },
    };
  });
}

it.each(customVideoTemplates)(
  'runs $name from the real tool service through durable worker and real media probe to COS/asset publication',
  async (template) => {
    const f = await fixture();
    const wire = await supplier(template);
    const authMode = template.driver === 'vidu-videos' ? 'token' : 'bearer';
    const rawModelId =
      template.submitPath === '/videos/text2video' ? 'kling-v2-5-turbo' : 'vendor/qa-model-001';
    const { card, model } = await f.add(template, wire.baseUrl + '/v1beta', authMode, rawModelId);
    const accepted = await f.create(model.modelRef);
    const row = await f.read(accepted.job.id);
    expect(row.admitted).toMatchObject({
      providerKind: 'custom',
      providerConfigId: card.id,
      endpoint: { baseUrl: card.baseUrl, authMode, allowLoopback: true },
    });
    expect(row.snapshot.providerKind).toBe('custom');
    expect(JSON.stringify(row)).not.toContain('fixture-video-key');
    await f.run(await f.next());
    await f.run(await f.next());
    const job = await f.service.get(f.actor, accepted.job.id);
    expect(job.state).toBe('completed');
    expect(job.outputs).toHaveLength(1);
    if (rawModelId === 'kling-v2-5-turbo')
      expect(job.effectiveParameters).not.toHaveProperty('generateAudio');
    expect(f.probe).toHaveBeenCalledOnce();
    expect(f.objects.putVideo).toHaveBeenCalledOnce();
    expect(f.objects.copy).toHaveBeenCalledOnce();
    expect(
      (
        await f.pool.query('SELECT owner_id,content_type,state FROM mio_assets WHERE id=$1', [
          job.outputs[0]!.assetId,
        ])
      ).rows,
    ).toEqual([{ owner_id: f.actor.userId, content_type: 'video/mp4', state: 'ready' }]);
    expect(wire.requests.filter((request) => request.method === 'POST')).toHaveLength(1);
    expect(wire.requests.filter((request) => request.method === 'GET')).toHaveLength(1);
    for (const request of wire.requests)
      expect(request.headers.authorization).toBe(
        (authMode === 'token' ? 'Token ' : 'Bearer ') + 'fixture-video-key',
      );
    const submitPath = template.submitPath.replace('{model}', encodeURIComponent(rawModelId));
    expect(wire.requests[0]!.path).toBe('/v1beta' + submitPath);
    expect(wire.requests[1]!.path).not.toContain('/v1beta/v1beta/');
    const submitted = JSON.parse(wire.requests[0]!.body.toString());
    if (template.driver === 'kling-videos') {
      expect(submitted.model_name).toBe(rawModelId);
      expect(submitted).not.toHaveProperty('sound');
      expect(submitted).not.toHaveProperty('settings.audio');
      if (template.submitPath === '/videos/omni-video')
        expect(submitted).toHaveProperty('contents');
    } else if (template.driver !== 'veo-videos') {
      expect(submitted.model).toBe(rawModelId);
    }
    expect(f.unexpected).not.toHaveBeenCalled();
  },
  30000,
);

it('sends each missing Vidu subject marker once in the private canvas prompt and preserves the authored history', async () => {
  const f = await fixture();
  const template = customVideoTemplates[3]!;
  const wire = await supplier(template);
  const { model } = await f.add(template, wire.baseUrl + '/ent/v2', 'token');
  const { capabilitiesVersion } = await f.service.capabilities(f.actor, model.modelRef);
  vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
    url.startsWith('http://127.0.0.1:') ? clientFetch(url, init) : f.unexpected(url, init),
  );
  const api = await serveCanvas(
    f.databaseURL,
    f.actor,
    randomUUID(),
    false,
    undefined,
    undefined,
    f.objects,
    undefined,
    {
      ports: { video: f.service },
    },
  );
  const { firstCanvasId } = await api.project();
  const path = 'canvases/' + firstCanvasId;
  const saved = await api.request(path, 'PATCH', {
    requestId: randomUUID(),
    baseRevision: 0,
    document: document([node('movie', 'video')]),
  });
  expect(saved.status).toBe(200);
  const subjects = [];
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  f.objects.readPrefix.mockResolvedValue(png);
  f.objects.materialUrl.mockImplementation((key) => 'https://cos.invalid/' + key);
  for (const name of ['白鸽', '小船']) {
    const assetId = randomUUID();
    await f.pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at,source_etag)
       VALUES ($1,$2,'source.png','image/png',$3,$4,$4,'ready',now()+interval '1 hour','image-etag')`,
      [assetId, f.actor.userId, png.length, 'mio/raw/' + assetId + '/source.png'],
    );
    subjects.push({ name, images: [{ assetId }] });
  }
  const prompt = '  [@白鸽] 掠过小船  ';
  const providerPrompt = '[@白鸽] 掠过小船\n[@小船]';
  const body = {
    requestId: randomUUID(),
    nodeId: 'movie',
    operation: 'video.generate',
    baseRevision: 1,
    expectedOutputVersion: 0,
    modelRef: model.modelRef,
    expectedCapabilitiesVersion: capabilitiesVersion,
    parameters: { mode: 'reference_subjects', subjects, prompt },
  };
  const response = await api.request(path + '/executions', 'POST', body);
  expect(response.status, await response.clone().text()).toBe(202);
  const receipt = await response.json();
  expect(receipt.displayPrompt).toBe(prompt);
  const job = await f.next();
  expect(job.command.request.parameters.prompt).toBe(prompt);
  expect(job.command.providerPrompt).toBe(providerPrompt);
  await f.run(job);
  await f.policy(true, false);
  await f.run(await f.next());
  expect(wire.requests.map(({ method }) => method)).toEqual(['POST', 'GET']);
  expect(wire.requests[0]!.path).toBe('/ent/v2/reference2video');
  expect(JSON.parse(wire.requests[0]!.body.toString())).toMatchObject({
    prompt: providerPrompt,
    subjects: subjects.map(({ name, images }) => ({
      name,
      images: images.map(({ assetId }) => 'https://cos.invalid/mio/raw/' + assetId + '/source.png'),
    })),
  });
  const view = await f.service.get(f.actor, job.id);
  expect(view).toMatchObject({ state: 'completed', effectiveParameters: { prompt } });
  const history = (
    await f.pool.query(
      'SELECT display_prompt,source_snapshot FROM mio_asset_history WHERE context_id=$1',
      [firstCanvasId],
    )
  ).rows;
  expect(history).toMatchObject([{ display_prompt: prompt }]);
  expect(JSON.stringify([receipt, view, history])).not.toContain('[@小船]');
  expect(f.unexpected).not.toHaveBeenCalled();
}, 30_000);

it.each(['baseUrl', 'authMode'] as const)(
  'refuses a moved card at query (%s) and resumes the original task only after the endpoint matches',
  async (field) => {
    const f = await fixture();
    const template = customVideoTemplates[3]!;
    const wire = await supplier(template);
    const { card, model } = await f.add(template, wire.baseUrl + '/v1', 'token');
    const accepted = await f.create(model.modelRef);
    await f.run(await f.next());
    const credential = vi.spyOn(f.bridge, 'resolveImageTaskCredential');
    const moved = await f.custom.patchProvider(
      f.actor.userId,
      card.id,
      card.revision,
      field === 'baseUrl' ? { baseUrl: wire.baseUrl + '/moved/v1' } : { authMode: 'bearer' },
    );
    const rotated = await f.custom.putCredential(
      f.actor.userId,
      card.id,
      moved.revision,
      'fixture-rotated-key',
    );
    await f.run(await f.next());
    expect((await f.service.get(f.actor, accepted.job.id)).error?.code).toBe(
      'VIDEO_QUERY_CREDENTIAL_UNAVAILABLE',
    );
    expect(wire.requests).toHaveLength(1);
    expect(credential).toHaveBeenCalledWith(f.actor.userId, card.id, 'custom');
    await f.custom.patchProvider(f.actor.userId, card.id, rotated.revision, {
      baseUrl: card.baseUrl,
      authMode: card.authMode,
    });
    await f.run(await f.next());
    expect((await f.service.get(f.actor, accepted.job.id)).state).toBe('completed');
    expect(wire.requests).toHaveLength(2);
    expect(wire.requests[1]!.headers.authorization).toBe('Token fixture-rotated-key');
    expect(f.unexpected).not.toHaveBeenCalled();
  },
  30000,
);

it('preserves policy rejection codes before submit and rejects new admissions without touching a supplier', async () => {
  const f = await fixture();
  const template = customVideoTemplates[0]!;
  const wire = await supplier(template);
  const { model } = await f.add(template, wire.baseUrl + '/v1');
  for (const [enabled, allowLoopback, code] of [
    [false, true, 'CUSTOM_PROVIDER_DISABLED'],
    [true, false, 'CUSTOM_PROVIDER_LOOPBACK_DISABLED'],
  ] as const) {
    await f.policy(true, true);
    const accepted = await f.create(model.modelRef);
    await f.policy(enabled, allowLoopback);
    await f.run(await f.next());
    expect(await f.service.get(f.actor, accepted.job.id)).toMatchObject({
      state: 'rejected',
      error: { code },
    });
    await expect(f.create(model.modelRef)).rejects.toMatchObject({ status: 403, code });
  }
  expect(wire.requests).toEqual([]);
  expect(f.unexpected).not.toHaveBeenCalled();
});

it('rejects certified materials through the real workbench HTTP entry before binding or supplier calls', async () => {
  const f = await fixture();
  const template = customVideoTemplates[0]!;
  const wire = await supplier(template);
  const { model } = await f.add(template, wire.baseUrl + '/v1', 'bearer', 'doubao-seedance-2.0');
  const handler = createVideoGenerationHandler(f.service, async () => f.actor, [
    'https://client.fixture',
  ]);
  const server = createServer(handler);
  const { port } = await listenLoopback(server);
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const capabilities = await f.service.capabilities(f.actor, model.modelRef);
  const requestId = randomUUID();
  const response = await clientFetch(`http://127.0.0.1:${port}/api/v1/generations/videos`, {
    method: 'POST',
    headers: { origin: 'https://client.fixture', 'content-type': 'application/json' },
    body: JSON.stringify({
      requestId,
      modelRef: model.modelRef,
      expectedCapabilitiesVersion: capabilities.capabilitiesVersion,
      parameters: {
        mode: 'full',
        prompt: 'Materials must stay isolated',
        references: [{ materialId: randomUUID() }],
      },
    }),
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: { code: 'VIDEO_MATERIAL_MODE_UNSUPPORTED' },
  });
  expect(await f.store.byRequest(f.actor.userId, requestId)).toBeUndefined();
  expect(wire.requests).toEqual([]);
  expect(f.unexpected).not.toHaveBeenCalled();
});

it.each([421, 503])(
  'keeps an unknown HTTP %i submission as one durable POST without issuing a replacement task',
  async (status) => {
    const f = await fixture();
    const template = customVideoTemplates[0]!;
    const wire = await supplier(template, undefined, status);
    const { model } = await f.add(template, wire.baseUrl + '/v1');
    const requestId = randomUUID();
    const { job } = await f.create(model.modelRef, requestId);
    await f.run(await f.next());
    expect(await f.service.get(f.actor, job.id)).toMatchObject({
      state: 'unknown',
      stage: 'done',
      error: { code: 'VIDEO_SUBMISSION_UNKNOWN' },
      recovery: { available: false },
      outputs: [],
    });
    await expect(f.service.recover(f.actor, job.id)).rejects.toMatchObject({
      code: 'RESULT_CONFLICT',
    });
    expect((await f.create(model.modelRef, requestId)).job.id).toBe(job.id);
    expect(await f.execution.claim()).toBeUndefined();
    expect(wire.requests).toHaveLength(1);
    expect(wire.requests[0]!.method).toBe('POST');
    expect(wire.requests[0]!.body.length).toBeGreaterThan(0);
  },
);

it.each([
  [false, true],
  [true, false],
] as const)(
  'finishes admitted query and expired URL recovery after policy changes to enabled=%s, loopback=%s',
  async (enabled, allowLoopback) => {
    const f = await fixture();
    const template = customVideoTemplates[3]!;
    const wire = await supplier(
      template,
      (attempt) => `https://media.fixture/${attempt === 1 ? 'expired' : 'fresh'}.mp4`,
    );
    const { card, model } = await f.add(template, wire.baseUrl + '/v1', 'token');
    const accepted = await f.create(model.modelRef);
    await f.run(await f.next());
    const credential = vi.spyOn(f.bridge, 'resolveImageTaskCredential');
    await f.policy(enabled, allowLoopback);
    f.setDownload((url) =>
      url.pathname === '/expired.mp4' ? new Response(null, { status: 410 }) : new Response(f.bytes),
    );
    await f.run(await f.next());
    expect((await f.service.get(f.actor, accepted.job.id)).state).toBe('materialization_failed');
    expect((await f.read(accepted.job.id)).checkpoint?.recoveryQuery).toBeUndefined();
    await f.service.recover(f.actor, accepted.job.id);
    expect((await f.read(accepted.job.id)).checkpoint?.recoveryQuery).toEqual({
      state: 'available',
    });
    await f.run(await f.next());
    await f.run(await f.next());
    expect((await f.service.get(f.actor, accepted.job.id)).state).toBe('completed');
    expect(wire.requests.filter(({ method }) => method === 'POST')).toHaveLength(1);
    expect(wire.requests.filter(({ method }) => method === 'GET')).toHaveLength(2);
    expect(
      credential.mock.calls.every(
        ([owner, id, kind]) => owner === f.actor.userId && id === card.id && kind === 'custom',
      ),
    ).toBe(true);
    expect(f.downloaded.mock.calls.map(([url]) => url)).toEqual([
      'https://media.fixture/expired.mp4',
      'https://media.fixture/expired.mp4',
      'https://media.fixture/fresh.mp4',
    ]);
    expect(f.unexpected).not.toHaveBeenCalled();
  },
  30000,
);

it.each(['baseUrl', 'authMode'] as const)(
  'refuses a moved card at expired URL recovery (%s) without a credential or POST fallback',
  async (field) => {
    const f = await fixture();
    const template = customVideoTemplates[3]!;
    const wire = await supplier(template);
    const { card, model } = await f.add(template, wire.baseUrl + '/v1', 'token');
    const accepted = await f.create(model.modelRef);
    await f.run(await f.next());
    const credential = vi.spyOn(f.bridge, 'resolveImageTaskCredential');
    f.setDownload(() => new Response(null, { status: 410 }));
    await f.run(await f.next());
    expect((await f.service.get(f.actor, accepted.job.id)).state).toBe('materialization_failed');
    expect((await f.read(accepted.job.id)).checkpoint?.recoveryQuery).toBeUndefined();
    await f.service.recover(f.actor, accepted.job.id);
    expect((await f.read(accepted.job.id)).checkpoint?.recoveryQuery).toEqual({
      state: 'available',
    });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.setDownload(async () => {
      started.resolve();
      await release.promise;
      return new Response(null, { status: 410 });
    });
    const pending = f.run(await f.next());
    await started.promise;
    try {
      await f.custom.patchProvider(
        f.actor.userId,
        card.id,
        card.revision,
        field === 'baseUrl' ? { baseUrl: wire.baseUrl + '/moved/v1' } : { authMode: 'bearer' },
      );
    } finally {
      release.resolve();
    }
    await pending;
    expect((await f.service.get(f.actor, accepted.job.id)).state).toBe('materialization_failed');
    expect(wire.requests.filter(({ method }) => method === 'POST')).toHaveLength(1);
    expect(wire.requests.filter(({ method }) => method === 'GET')).toHaveLength(1);
    expect(credential).toHaveBeenCalledTimes(2);
    expect(credential).toHaveBeenLastCalledWith(f.actor.userId, card.id, 'custom');
    expect(f.probe).not.toHaveBeenCalled();
    expect(f.unexpected).not.toHaveBeenCalled();
  },
  30000,
);

it('keeps a mismatched Veo result unknown without checkpoint, download or registration', async () => {
  const f = await fixture();
  const template = customVideoTemplates[4]!;
  const wire = await imageSupplier(({ method }) => ({
    json:
      method === 'POST'
        ? { name: 'operations/original' }
        : {
            name: '/v1beta/operations/another',
            done: true,
            response: { generatedVideos: [{ video: { uri: 'https://media.fixture/other.mp4' } }] },
          },
  }));
  const { model } = await f.add(template, wire.baseUrl + '/v1beta');
  const { job } = await f.create(model.modelRef);
  await f.run(await f.next());
  await f.run(await f.next());
  expect(await f.service.get(f.actor, job.id)).toMatchObject({
    state: 'unknown',
    stage: 'done',
    error: { code: 'VIDEO_QUERY_IDENTITY_INVALID' },
    outputs: [],
    recovery: { available: false },
  });
  expect((await f.read(job.id)).checkpoint).toBeNull();
  expect(f.downloaded).not.toHaveBeenCalled();
  expect(f.objects.putVideo).not.toHaveBeenCalled();
  expect(f.probe).not.toHaveBeenCalled();
  expect(f.objects.copy).not.toHaveBeenCalled();
  expect(
    (await f.pool.query('SELECT id FROM mio_assets WHERE owner_id=$1', [f.actor.userId])).rows,
  ).toEqual([]);
  expect(wire.requests.map(({ method }) => method)).toEqual(['POST', 'GET']);
  expect(wire.requests[1]!.path).toBe('/v1beta/operations/original');
  expect(f.unexpected).not.toHaveBeenCalled();
});

it('rejects an authenticated Veo result from the frozen origin without trying to download it', async () => {
  const f = await fixture();
  const template = customVideoTemplates[4]!;
  const { model } = await f.add(template, 'https://veo.fixture/v1beta');
  const transport = vi.fn<typeof fetch>().mockImplementation(async (_url, options) =>
    Response.json(
      options?.method === 'POST'
        ? { name: 'operations/veo-private' }
        : {
            done: true,
            response: {
              generatedVideos: [{ video: { uri: 'https://veo.fixture/private.mp4' } }],
            },
          },
    ),
  );
  f.transports.transport = transport;
  const accepted = await f.create(model.modelRef);
  await f.run(await f.next());
  await f.run(await f.next());
  expect(await f.service.get(f.actor, accepted.job.id)).toMatchObject({
    state: 'failed',
    error: { code: 'VIDEO_AUTHENTICATED_RESULT_UNSUPPORTED' },
  });
  expect(transport.mock.calls.map(([url]) => String(url))).toEqual([
    'https://veo.fixture/v1beta/models/vendor%2Fnative-model:predictLongRunning',
    'https://veo.fixture/v1beta/operations/veo-private',
  ]);
  expect(f.downloaded).not.toHaveBeenCalled();
  expect(f.probe).not.toHaveBeenCalled();
  expect(f.unexpected).not.toHaveBeenCalled();
}, 15000);

it('resolves a historical OneLink task with no admitted providerConfigId through the original account only', async () => {
  const f = await fixture();
  const saved = await f.bridge.save(f.actor, 0, 'fixture-onelink-old-key');
  const modelId = 'doubao-seedance-1.5-pro';
  await f.providerStore.importRoutes(legacyVideoRouteEntries([modelId]));
  const modelRef = (await f.onelink.catalog(f.actor, 'video')).items[0]!.modelRef;
  const snapshot = await f.onelink.snapshotVideo(f.actor, modelRef);
  const request = {
    requestId: randomUUID(),
    modelRef,
    expectedCapabilitiesVersion: snapshot.capabilitiesVersion,
    parameters: {
      mode: 'text_to_video' as const,
      prompt: 'Historical account fallback',
      durationSeconds: 8,
    },
  };
  const accepted = await f.store.create(
    f.actor.userId,
    request,
    videoRequestHash(request),
    { request, inputSnapshot: [] },
    {
      driver: snapshot.profile,
      modelKey: snapshot.modelKey,
      credentialVersion: snapshot.credentialVersion,
      catalogVersion: snapshot.catalogVersion,
      adaptationVersion: snapshot.adaptationVersion,
    },
    {
      providerConfigId: snapshot.providerConfigId,
      credentialVersion: snapshot.credentialVersion,
      credential: snapshot.credential,
    },
    { route: snapshot.route, modelId },
  );
  const transport = vi.fn<typeof fetch>().mockImplementation(async (url, options) => {
    expect(new URL(String(url)).origin).toBe('https://api.onelinkai.cloud');
    return Response.json(
      options?.method === 'POST'
        ? { id: 'legacy-task' }
        : {
            id: 'legacy-task',
            status: 'succeeded',
            content: { video_url: 'https://media.fixture/legacy.mp4' },
          },
    );
  });
  f.transports.transport = transport;
  const credential = vi.spyOn(f.bridge, 'resolveImageTaskCredential');
  await f.run(await f.next());
  await f.bridge.save(f.actor, saved.revision, 'fixture-onelink-current-key');
  await f.run(await f.next());
  expect((await f.service.get(f.actor, accepted.jobId)).state).toBe('completed');
  expect(credential).toHaveBeenCalledWith(f.actor.userId, undefined, 'onelink');
  expect(new Headers(transport.mock.calls[1]![1]?.headers).get('authorization')).toBe(
    'Bearer fixture-onelink-current-key',
  );
  expect(transport.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
  expect(f.unexpected).not.toHaveBeenCalled();
}, 15000);

it('rejects a string credential for a frozen custom endpoint without leaking it or resubmitting', async () => {
  const f = await fixture();
  const template = customVideoTemplates[3]!;
  const wire = await supplier(template);
  const { model } = await f.add(template, wire.baseUrl + '/v1', 'token');
  const accepted = await f.create(model.modelRef);
  await f.run(await f.next());
  const credential = vi
    .spyOn(f.bridge, 'resolveImageTaskCredential')
    .mockResolvedValueOnce('wrong-onelink-key');
  await f.run(await f.next());
  expect((await f.service.get(f.actor, accepted.job.id)).error?.code).toBe(
    'VIDEO_QUERY_CREDENTIAL_UNAVAILABLE',
  );
  expect(wire.requests).toHaveLength(1);
  credential.mockRestore();
  await f.run(await f.next());
  expect((await f.service.get(f.actor, accepted.job.id)).state).toBe('completed');
  expect(wire.requests).toHaveLength(2);
  expect(
    wire.requests.some(({ headers }) =>
      String(headers.authorization).includes('wrong-onelink-key'),
    ),
  ).toBe(false);
  expect(wire.requests.filter(({ method }) => method === 'POST')).toHaveLength(1);
}, 30000);
