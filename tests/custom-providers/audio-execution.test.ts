import COS from 'cos-nodejs-sdk-v5';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createProviderBridge } from '../../src/custom-providers/bridge/index.ts';
import { createCustomProviderHandler } from '../../src/custom-providers/http.ts';
import { createCustomProviderStore } from '../../src/custom-providers/storage/index.ts';
import { customProviderSchemaSQL } from '../../src/custom-providers/storage/schema.ts';
import { writeCustomProviderPolicy } from '../../src/custom-providers/storage/policy.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { createCosStorage } from '../../src/integrations/cos.ts';
import { downloadAudio } from '../../src/integrations/onelink/audio.ts';
import { ONELINK_ORIGIN } from '../../src/integrations/onelink/models.ts';
import { makeAudioRouteFixture } from '../providers/fixtures/onelink-audio-route.ts';
import { createAudioHandler } from '../../src/audio/http.ts';
import { createAudioJobService } from '../../src/audio/jobs/service.ts';
import { startAudioAssetDelivery } from '../../src/audio/jobs/asset-outbox.ts';
import type { AudioInspection, AudioInspectionInput } from '@mio/compute-contracts';
import { authDatabase } from '../support/auth-database.ts';
import { listenLoopback } from '../support/http-server.ts';

async function fixture(legacy = false, bytes = Buffer.from('controlled custom audio output')) {
  const database = await authDatabase(),
    assetDatabase = await authDatabase();
  const pool = new Pool({ connectionString: database.url }),
    assetPool = new Pool({ connectionString: assetDatabase.url });
  await pool.query(providerSchemaSQL + customProviderSchemaSQL);
  await assetPool.query(assetSchemaSQL);
  const config = {
    databaseURL: database.url,
    masterKey: randomBytes(32),
    masterKeyId: 'custom-audio-execution',
  };
  const store = await createProviderStore(config),
    custom = await createCustomProviderStore(config);
  const onelink = createProviderService(store, config, async () => {
    if (!legacy) throw new Error('unexpected discovery');
    return Response.json({ data: [{ id: 'legacy-audio' }] });
  });
  const bridge = createProviderBridge(onelink, store, custom, false, false);
  const actor = { userId: randomUUID(), sessionId: 'custom-audio' },
    foreign = { userId: randomUUID(), sessionId: 'foreign' };
  const reply = {
    mode: 'hex' as 'hex' | 'url' | 'unknown' | '421' | 'rejected',
    voices: ['voice-a', 'voice-b'],
    generationGate: undefined as Promise<void> | undefined,
  };
  const generations: { path: string; body: unknown; auth: string | undefined }[] = [];
  const voiceReads: string[] = [];
  const uploads: {
    key: string;
    acl: string | undefined;
    sha256: string | undefined;
    bytes: Buffer;
  }[] = [];
  const objectMap = new Map<string, { bytes: Buffer; etag: string; sha256: string }>();
  const supplier = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '', 'http://fixture');
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const content = Buffer.concat(chunks);
      if (url.pathname.endsWith('/get_voice')) {
        voiceReads.push(url.pathname);
        response.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            base_resp: { status_code: 0 },
            system_voice: reply.voices.map((id) => ({
              voice_id: id,
              voice_name: id,
              description: ['English'],
            })),
            voice_generation: [],
          }),
        );
      } else if (url.pathname.endsWith('/t2a_v2')) {
        generations.push({
          path: url.pathname,
          body: content.length ? JSON.parse(content.toString()) : null,
          auth: request.headers.authorization,
        });
        await reply.generationGate;
        if (reply.mode === '421')
          response.writeHead(421).end(JSON.stringify({ message: 'uncertain' }));
        else if (reply.mode === 'rejected')
          response.writeHead(403).end(JSON.stringify({ base_resp: { status_msg: '音色未授权' } }));
        else if (reply.mode === 'unknown')
          response.writeHead(200).end('{unreadable acknowledgement');
        else
          response.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              base_resp: { status_code: 0 },
              data:
                reply.mode === 'hex'
                  ? { audio: bytes.toString('hex') }
                  : { audio_url: 'https://audio-result.fixture/output.wav' },
            }),
          );
      } else if (request.method === 'PUT') {
        const key = decodeURIComponent(url.pathname.slice(1));
        const sha256 = String(request.headers['x-cos-meta-sha256']);
        const etag = '"' + createHash('md5').update(content).digest('hex') + '"';
        uploads.push({
          key,
          acl:
            typeof request.headers['x-cos-acl'] === 'string'
              ? request.headers['x-cos-acl']
              : undefined,
          sha256,
          bytes: content,
        });
        objectMap.set(key, { bytes: content, etag, sha256 });
        response.writeHead(200, { etag }).end();
      } else if (request.method === 'HEAD') {
        const object = objectMap.get(decodeURIComponent(url.pathname.slice(1)));
        if (!object) response.writeHead(404).end();
        else
          response
            .writeHead(200, {
              etag: object.etag,
              'content-length': object.bytes.length,
              'x-cos-meta-sha256': object.sha256,
            })
            .end();
      } else response.writeHead(404).end();
    })();
  });
  const address = await listenLoopback(supplier);
  // putObject calls the SDK's internal submitRequest directly, bypassing request().
  // Redirect that actual method before it starts; bytes, ACL and reply parsing stay real.
  const originalPut = COS.prototype.putObject;
  const sdk = vi.spyOn(COS.prototype, 'putObject').mockImplementation(function (
    this: COS,
    ...args
  ) {
    const client = this as unknown as { options: { Domain: string; Protocol: string } };
    client.options.Domain = `http://127.0.0.1:${address.port}`;
    client.options.Protocol = 'http:';
    return originalPut.apply(this, args);
  });
  const objects = createCosStorage({
    databaseURL: assetDatabase.url,
    bucket: 'mio-fixture-1234567890',
    region: 'ap-shanghai',
    secretId: 'fixture',
    secretKey: 'fixture',
  });
  const assets = new AssetStore(assetPool);
  const owned = vi.spyOn(assets, 'owned');
  const inspect = vi.fn(async (input: AudioInspectionInput): Promise<AudioInspection> => {
    const object = objectMap.get(input.key)!;
    expect(input.etag).toBe(object.etag);
    expect(input.sha256).toBe(object.sha256);
    return {
      durationMs: 1500,
      format: 'wav',
      mimeType: 'audio/wav',
      codec: 'pcm_s16le',
      sampleRate: 32000,
      channels: 1,
      sizeBytes: object.bytes.length,
      sha256: object.sha256,
    };
  });
  const downloads: string[] = [];
  const jobs = createAudioJobService(
    onelink.audioStore,
    bridge,
    objects,
    { inspect, close: async () => {} },
    assets,
    {
      pollMs: 5,
      download: (url, signal) =>
        downloadAudio(url, signal, async (target, checkedSignal, consume) => {
          checkedSignal.throwIfAborted();
          downloads.push(target.href);
          expect(target.protocol).toBe('https:');
          return consume(new Response(new Uint8Array(bytes)));
        }),
    },
  );
  const delivery = startAudioAssetDelivery(onelink.audioStore.assetOutbox, (id, event) =>
    assets.applyAudioAssetEvent(id, event),
  );
  const origin = 'https://ui.fixture';
  const identity = async (headers: Headers) =>
    headers.get('cookie') === 'owner' ? actor : foreign;
  const audio = createAudioHandler(bridge, identity, [origin], jobs);
  const customHttp = createCustomProviderHandler(custom, identity, [origin], {
    ...bridge,
    audioGenerationEnabled: true,
  });
  const api = createServer(
    (request, response) =>
      void (request.url?.startsWith('/api/v1/providers') ? customHttp : audio)(request, response),
  );
  const apiAddress = await listenLoopback(api);
  onTestFinished(async () => {
    await jobs.close();
    await delivery.close();
    await bridge.close();
    await custom.close();
    sdk.mockRestore();
    vi.unstubAllGlobals();
    api.closeAllConnections();
    supplier.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => api.close(() => resolve())),
      new Promise<void>((resolve) => supplier.close(() => resolve())),
    ]);
    await pool.end();
    await assetPool.end();
    await database.close();
    await assetDatabase.close();
  });
  const setPolicy = async (enabled: boolean, allowLoopback = true) => {
    const current = await custom.policy();
    await writeCustomProviderPolicy(pool, {
      expectedRevision: current.revision,
      enabled,
      allowLoopback,
      updatedBy: 'fixture',
    });
  };
  await setPolicy(true);
  const card = await custom.createProvider(actor.userId, {
    displayName: 'Custom TTS',
    baseUrl: `http://127.0.0.1:${address.port}/custom/v1`,
    authMode: 'bearer',
    defaultProtocol: 'openai-chat',
    apiKey: 'custom-tts-secret',
  });
  const model = (
    await custom.createModel(actor.userId, card.id, {
      rawModelId: 'speech-custom',
      usage: 'voice',
      operation: 'audio.tts',
      driver: 'minimax-tts',
      isDefault: true,
    })
  ).model;
  const voiceRef = await custom.voices.upsertManual(actor.userId, card.id, {
    upstreamId: 'voice-a',
    name: 'Voice A',
  });
  const request = (path: string, method = 'GET', body?: unknown, owner = true) =>
    fetch(`http://127.0.0.1:${apiAddress.port}` + path, {
      method,
      headers: {
        origin,
        cookie: owner ? 'owner' : 'foreign',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const body = {
    requestId: randomUUID(),
    modelRef: model.modelRef,
    voiceRef,
    text: 'Custom TTS output',
    mode: 'standard',
    parameters: { format: 'wav', speed: 1, volume: 1, pitch: 0 },
  };
  const wait = async (id: string, status: string) => {
    await vi.waitFor(
      async () => {
        const current = await jobs.get(actor, id);
        expect(
          current.status,
          JSON.stringify({
            current,
            uploads: uploads.length,
            inspections: inspect.mock.calls.length,
          }),
        ).toBe(status);
      },
      { timeout: 5000, interval: 10 },
    );
    return jobs.get(actor, id);
  };
  return {
    actor,
    foreign,
    bridge,
    custom,
    onelink,
    store,
    supplierOrigin: `http://127.0.0.1:${address.port}`,
    jobs,
    pool,
    assetPool,
    assets,
    owned,
    inspect,
    uploads,
    objectMap,
    generations,
    voiceReads,
    reply,
    bytes,
    downloads,
    card,
    model,
    voiceRef,
    request,
    body,
    wait,
    setPolicy,
  };
}

it.each(['hex', 'url'] as const)(
  'runs the actual custom %s POST through private SDK upload, inspection, publication and history',
  async (mode) => {
    const f = await fixture();
    f.reply.mode = mode;
    const response = await f.request('/api/v1/audio/jobs', 'POST', f.body);
    expect(response.status, await response.clone().text()).toBe(202);
    const accepted = await response.json();
    const ready = await f.wait(accepted.jobId, 'ready');
    expect(ready.errorCode).toBeNull();
    expect(f.generations).toEqual([
      {
        path: '/custom/v1/t2a_v2',
        auth: 'Bearer custom-tts-secret',
        body: {
          model: 'speech-custom',
          text: f.body.text,
          stream: false,
          output_format: 'hex',
          voice_setting: { voice_id: 'voice-a', speed: 1, vol: 1, pitch: 0 },
          audio_setting: { format: 'wav', sample_rate: 32000, bitrate: 128000, channel: 1 },
        },
      },
    ]);
    expect(f.downloads).toEqual(mode === 'url' ? ['https://audio-result.fixture/output.wav'] : []);
    expect(f.uploads).toHaveLength(1);
    expect(f.uploads[0]).toMatchObject({
      acl: 'private',
      bytes: f.bytes,
      sha256: createHash('sha256').update(f.bytes).digest('hex'),
    });
    expect(f.inspect).toHaveBeenCalledTimes(1);
    const row = (
      await f.pool.query('SELECT owner_id,admission,input,status FROM mio_audio_jobs WHERE id=$1', [
        ready.jobId,
      ])
    ).rows[0];
    expect(row).toMatchObject({
      owner_id: f.actor.userId,
      status: 'ready',
      admission: {
        providerKind: 'custom',
        catalogVersion: null,
        modelRef: f.model.modelRef,
        providerConfigId: f.card.id,
        endpoint: { baseUrl: f.card.baseUrl },
      },
      input: { voiceRef: f.voiceRef, upstreamVoiceId: 'voice-a' },
    });
    expect(JSON.stringify(row)).not.toContain('custom-tts-secret');
    expect(
      (
        await f.assetPool.query('SELECT owner_id,state,raw_key FROM mio_assets WHERE id=$1', [
          ready.assetIds[0],
        ])
      ).rows[0],
    ).toMatchObject({ owner_id: f.actor.userId, state: 'ready', raw_key: f.uploads[0]!.key });
    const records = await f.jobs.records(f.actor, new URLSearchParams());
    expect(records.items).toEqual([
      expect.objectContaining({
        recordId: ready.recordId,
        modelRef: f.model.modelRef,
        voiceRef: f.voiceRef,
        text: f.body.text,
      }),
    ]);
    await vi.waitFor(
      async () =>
        expect(
          (
            await f.assetPool.query(
              'SELECT business_task_id,source_snapshot FROM mio_asset_history WHERE asset_id=$1',
              [ready.assetIds[0]],
            )
          ).rows,
        ).toEqual([
          expect.objectContaining({
            business_task_id: ready.jobId,
            source_snapshot: expect.objectContaining({
              modelRef: f.model.modelRef,
              voiceRef: f.voiceRef,
              text: f.body.text,
            }),
          }),
        ]),
      { timeout: 3500 },
    );
    const replay = await (await f.request('/api/v1/audio/jobs', 'POST', f.body)).json();
    expect(replay.jobId).toBe(ready.jobId);
    expect(f.generations).toHaveLength(1);
  },
);

it.each([7, 9])(
  'publishes a %i MiB custom TTS output once across the default 16 MiB transport boundary',
  async (mib) => {
    const bytes = Buffer.alloc(mib * 1024 * 1024, 0xab);
    const f = await fixture(false, bytes);
    const response = await f.request('/api/v1/audio/jobs', 'POST', f.body);
    expect(response.status).toBe(202);
    const { jobId } = await response.json();
    const ready = await f.wait(jobId, 'ready');
    expect(ready.assetIds).toHaveLength(1);
    expect(f.uploads).toHaveLength(1);
    expect(f.uploads[0]!.bytes.equals(bytes)).toBe(true);
    expect(f.uploads[0]!.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    const replay = await f.request('/api/v1/audio/jobs', 'POST', f.body);
    expect(await replay.json()).toMatchObject({ jobId, status: 'ready' });
    expect(f.generations).toHaveLength(1);
  },
);

it.each(['global', 'loopback'] as const)(
  'fails exact %s policy at an explicit pre-dispatch barrier with zero generation POST',
  async (kind) => {
    const f = await fixture();
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const dispatch = f.bridge.assertImageDispatch;
    vi.spyOn(f.bridge, 'assertImageDispatch').mockImplementation(async (endpoint) => {
      entered.resolve();
      await release.promise;
      await dispatch(endpoint);
    });
    let id: string;
    try {
      const response = await f.request('/api/v1/audio/jobs', 'POST', f.body);
      expect(response.status, await response.clone().text()).toBe(202);
      id = (await response.json()).jobId;
      await entered.promise;
      await f.setPolicy(kind !== 'global', kind !== 'loopback');
    } finally {
      release.resolve();
    }
    const failed = await f.wait(id!, 'failed');
    expect(failed.errorCode).toBe(
      kind === 'global' ? 'CUSTOM_PROVIDER_DISABLED' : 'CUSTOM_PROVIDER_LOOPBACK_DISABLED',
    );
    expect(f.generations).toEqual([]);
    expect(f.uploads).toEqual([]);
    expect(f.inspect).not.toHaveBeenCalled();
    await f.setPolicy(true);
    const replay = await (await f.request('/api/v1/audio/jobs', 'POST', f.body)).json();
    expect(replay).toMatchObject({
      jobId: failed.jobId,
      status: 'failed',
      errorCode: failed.errorCode,
    });
    expect(f.generations).toEqual([]);
  },
);

it('retains an audio rejection on authenticated replay without resubmission', async () => {
  const f = await fixture();
  f.reply.mode = 'rejected';
  const response = await f.request('/api/v1/audio/jobs', 'POST', f.body);
  expect(response.status).toBe(202);
  const { jobId } = await response.json();
  const expected = { errorCode: 'AUDIO_UPSTREAM_REJECTED', errorMessage: '音色未授权' };
  expect(await f.wait(jobId, 'failed')).toMatchObject(expected);
  expect(await (await f.request('/api/v1/audio/jobs/' + jobId, 'GET')).json()).toMatchObject(
    expected,
  );
  expect(f.generations).toHaveLength(1);
});

it.each(['unknown', '421'] as const)(
  'keeps a %s submission unknown under the original request identity without repeating its POST',
  async (mode) => {
    const f = await fixture();
    f.reply.mode = mode;
    const response = await f.request('/api/v1/audio/jobs', 'POST', f.body);
    expect(response.status, await response.clone().text()).toBe(202);
    const id = (await response.json()).jobId;
    expect(await f.wait(id, 'unknown')).toMatchObject({
      errorCode: 'AUDIO_SUBMIT_UNKNOWN',
      errorMessage: null,
      recoverable: false,
      assetIds: [],
    });
    expect(f.generations).toHaveLength(1);
    await expect(f.jobs.recover(f.actor, id)).rejects.toMatchObject({
      code: 'AUDIO_SUBMIT_UNKNOWN',
    });
    expect(await (await f.request('/api/v1/audio/jobs', 'POST', f.body)).json()).toMatchObject({
      jobId: id,
      status: 'unknown',
    });
    expect(f.generations).toHaveLength(1);
    expect(f.generations[0]!.body).toMatchObject({ text: f.body.text });
    expect(f.uploads).toEqual([]);
  },
);

it('uses actual audio HTTP modelRef/list/refresh/favorite/delete boundaries and rejects custom cloning before samples', async () => {
  const f = await fixture();
  const models = '/api/v1/audio/models?operation=tts';
  const catalog = await (await f.request(models)).json();
  expect(catalog).toMatchObject({
    items: [
      { providerId: f.card.id, providerName: f.card.displayName, modelRef: f.model.modelRef },
    ],
    defaultModelRef: f.model.modelRef,
  });
  expect(await (await f.request(models, 'GET', undefined, false)).json()).toEqual({
    items: [],
    defaultModelRef: null,
  });
  const list = await f.request('/api/v1/audio/voices?modelRef=' + f.model.modelRef);
  expect(list.status).toBe(200);
  const voices = await list.json();
  const manual = { voiceRef: f.voiceRef, providerId: f.card.id, manual: true };
  expect(voices).toMatchObject({
    total: 1,
    items: [manual],
  });
  const detail = await (await f.request('/api/v1/audio/voices/' + f.voiceRef)).json();
  expect(detail).toMatchObject(manual);
  expect(
    (
      await f.request(
        '/api/v1/audio/voices?modelRef=' + f.model.modelRef + '&modelRef=' + f.model.modelRef,
      )
    ).status,
  ).toBe(400);
  const refresh = await f.request('/api/v1/audio/voices/refresh', 'POST', {
    modelRef: f.model.modelRef,
  });
  expect(refresh.status).toBe(200);
  expect(f.voiceReads).toEqual(['/custom/v1/get_voice']);
  const all = await (await f.request('/api/v1/audio/voices')).json();
  expect(all.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining(manual),
      expect.objectContaining({ name: 'voice-b', providerId: f.card.id, manual: false }),
    ]),
  );
  expect(
    await (await f.request('/api/v1/audio/voices', 'GET', undefined, false)).json(),
  ).toMatchObject({ total: 0, items: [] });
  const favorite = await f.request('/api/v1/audio/voices/' + f.voiceRef, 'PATCH', {
    favorite: true,
  });
  expect(favorite.status).toBe(200);
  const updated = await favorite.json();
  expect(updated).toMatchObject({ ...manual, favorite: true });
  expect(JSON.stringify({ catalog, voices, detail, all, updated })).not.toMatch(
    /custom-tts-secret|credential|ciphertext|apiKey|baseUrl|authMode/i,
  );
  expect(
    (await f.request('/api/v1/audio/voices/' + f.voiceRef, 'GET', undefined, false)).status,
  ).toBe(404);
  const cloneBody = {
    requestId: randomUUID(),
    modelRef: f.model.modelRef,
    sampleAssetId: randomUUID(),
    name: 'Clone',
    sampleAuthorization: true,
    previewTextVersion: 'voice_preview_zh_v1',
    scriptId: 'S01',
    scriptVersion: 'recording_zh_v1',
    tags: [],
  };
  const clone = await f.request('/api/v1/audio/voices/clone', 'POST', cloneBody);
  expect(clone.status).toBe(409);
  expect(await clone.json()).toMatchObject({ error: { code: 'MODEL_USAGE_UNSUPPORTED' } });
  expect(f.owned).not.toHaveBeenCalled();
  expect(f.generations).toEqual([]);
  expect(f.uploads).toEqual([]);
  expect(f.inspect).not.toHaveBeenCalled();
  expect(
    (await f.pool.query('SELECT count(*)::integer AS count FROM mio_audio_jobs')).rows[0].count,
  ).toBe(0);
  expect((await f.request('/api/v1/audio/voices/' + f.voiceRef, 'DELETE')).status).toBe(204);
  expect((await f.request('/api/v1/audio/voices/' + f.voiceRef)).status).toBe(404);
});

it('distinguishes identical TTS model names by card and keeps the OneLink name when custom use is disabled', async () => {
  const f = await fixture(true);
  await f.store.importRoutes([makeAudioRouteFixture('legacy-audio')]);
  await f.onelink.save(f.actor, 0, 'legacy-audio-secret');
  await f.onelink.discover(f.actor);
  const [legacy] = await f.onelink.listAudioModels(f.actor, 'tts');
  const card = await f.custom.createProvider(f.actor.userId, {
    displayName: 'Second relay',
    baseUrl: f.supplierOrigin + '/second',
    authMode: 'bearer',
    defaultProtocol: 'openai-chat',
    apiKey: 'second-fixture-key',
  });
  const { model } = await f.custom.createModel(f.actor.userId, card.id, {
    usage: 'voice',
    rawModelId: f.model.rawModelId,
    operation: 'audio.tts',
    driver: 'minimax-tts',
  });
  const catalog = async () => (await f.request('/api/v1/audio/models?operation=tts')).json();
  const local = { modelRef: legacy!.modelRef, providerName: 'OneLinkAI' };
  const combined = await catalog();
  expect(combined).toMatchObject({
    defaultModelRef: f.model.modelRef,
    items: [
      local,
      {
        modelRef: f.model.modelRef,
        name: f.model.displayName,
        providerName: f.card.displayName,
        providerId: f.card.id,
      },
      {
        modelRef: model.modelRef,
        name: f.model.displayName,
        providerName: card.displayName,
        providerId: card.id,
      },
    ],
  });
  expect(combined.items[0]).not.toHaveProperty('providerId');
  expect(JSON.stringify(combined)).not.toMatch(/apiKey|baseUrl|authMode|secret|fixture-key/);
  await f.setPolicy(false);
  expect(await catalog()).toMatchObject({ items: [local] });
  expect(f.generations).toHaveLength(0);
  expect(f.voiceReads).toHaveLength(0);
});

it('shares owner capacity across OneLink/custom and serializes simultaneous identical custom intake', async () => {
  const f = await fixture(true);
  await f.store.importRoutes([makeAudioRouteFixture('legacy-audio')]);
  await f.onelink.save(f.actor, 0, 'legacy-audio-secret');
  await f.onelink.discover(f.actor);
  const legacyModel = (await f.onelink.listAudioModels(f.actor, 'tts'))[0]!;
  const legacyVoice = (
    await f.pool.query<{ id: string }>(
      `INSERT INTO mio_provider_voices(provider_id,source,upstream_id,name,descriptions,seen_seq)
       SELECT id,'system','legacy-voice','Legacy voice','[]',1
       FROM mio_provider_configs WHERE owner_id=$1 RETURNING id`,
      [f.actor.userId],
    )
  ).rows[0]!.id;
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const target = new URL(request.url);
    if (target.origin === ONELINK_ORIGIN)
      return realFetch(new Request(f.supplierOrigin + target.pathname, request));
    if (target.hostname !== '127.0.0.1') throw new Error('Unexpected fixture network target');
    return realFetch(request);
  });
  const released = Promise.withResolvers<void>();
  f.reply.generationGate = released.promise;
  let legacyId: string;
  let customId: string;
  try {
    const legacy = await f.request('/api/v1/audio/jobs', 'POST', {
      ...f.body,
      requestId: randomUUID(),
      modelRef: legacyModel.modelRef,
      voiceRef: legacyVoice,
    });
    expect(legacy.status, await legacy.clone().text()).toBe(202);
    legacyId = (await legacy.json()).jobId;
    await vi.waitFor(() => expect(f.generations).toHaveLength(1));
    const competing = await Promise.all([
      f.request('/api/v1/audio/jobs', 'POST', f.body),
      f.request('/api/v1/audio/jobs', 'POST', f.body),
    ]);
    expect(competing.map((response) => response.status).sort()).toEqual([200, 202]);
    const receipts = await Promise.all(competing.map((response) => response.json()));
    customId = receipts[0]!.jobId;
    expect(receipts[1]!.jobId).toBe(customId);
    await vi.waitFor(() => expect(f.generations).toHaveLength(2));
    const excess = await f.request('/api/v1/audio/jobs', 'POST', {
      ...f.body,
      requestId: randomUUID(),
    });
    expect(excess.status).toBe(429);
    expect(await excess.json()).toMatchObject({ error: { code: 'AUDIO_CONCURRENCY_LIMIT' } });
    expect(
      (await f.pool.query('SELECT id FROM mio_audio_jobs WHERE owner_id=$1', [f.actor.userId]))
        .rows,
    ).toHaveLength(2);
    expect(f.generations.map((entry) => entry.path).sort()).toEqual([
      '/custom/v1/t2a_v2',
      '/minimax/v1/t2a_v2',
    ]);
  } finally {
    released.resolve();
  }
  await Promise.all([f.wait(legacyId!, 'ready'), f.wait(customId!, 'ready')]);
  expect(f.generations).toHaveLength(2);
});

it('admits exactly one distinct custom request for the last owner slot while OneLink is active', async () => {
  const f = await fixture(true);
  await f.store.importRoutes([makeAudioRouteFixture('legacy-audio')]);
  await f.onelink.save(f.actor, 0, 'legacy-audio-secret');
  await f.onelink.discover(f.actor);
  const legacyModel = (await f.onelink.listAudioModels(f.actor, 'tts'))[0]!;
  const legacyVoice = (
    await f.pool.query<{ id: string }>(
      `INSERT INTO mio_provider_voices(provider_id,source,upstream_id,name,descriptions,seen_seq)
       SELECT id,'system','legacy-voice','Legacy voice','[]',1
       FROM mio_provider_configs WHERE owner_id=$1 RETURNING id`,
      [f.actor.userId],
    )
  ).rows[0]!.id;
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const target = new URL(request.url);
    if (target.origin === ONELINK_ORIGIN)
      return realFetch(new Request(f.supplierOrigin + target.pathname, request));
    if (target.hostname !== '127.0.0.1') throw new Error('Unexpected fixture network target');
    return realFetch(request);
  });
  const released = Promise.withResolvers<void>();
  f.reply.generationGate = released.promise;
  let legacyId: string;
  let customId: string;
  try {
    const legacy = await f.request('/api/v1/audio/jobs', 'POST', {
      ...f.body,
      requestId: randomUUID(),
      modelRef: legacyModel.modelRef,
      voiceRef: legacyVoice,
    });
    expect(legacy.status, await legacy.clone().text()).toBe(202);
    legacyId = (await legacy.json()).jobId;
    await vi.waitFor(() => expect(f.generations).toHaveLength(1));
    const bodies = Array.from({ length: 3 }, () => ({ ...f.body, requestId: randomUUID() }));
    const competing = await Promise.all(
      bodies.map((body) => f.request('/api/v1/audio/jobs', 'POST', body)),
    );
    expect(competing.map((response) => response.status).sort()).toEqual([202, 429, 429]);
    const receipts = await Promise.all(competing.map((response) => response.json()));
    customId = receipts[competing.findIndex((response) => response.status === 202)]!.jobId;
    for (const [index, response] of competing.entries())
      if (response.status === 429)
        expect(receipts[index]).toMatchObject({ error: { code: 'AUDIO_CONCURRENCY_LIMIT' } });
    await vi.waitFor(() => expect(f.generations).toHaveLength(2));
    expect(
      (
        await f.pool.query(
          "SELECT id FROM mio_audio_jobs WHERE owner_id=$1 AND status IN ('queued','submitted','materializing')",
          [f.actor.userId],
        )
      ).rows,
    ).toHaveLength(2);
    expect(f.generations.map((entry) => entry.path).sort()).toEqual([
      '/custom/v1/t2a_v2',
      '/minimax/v1/t2a_v2',
    ]);
  } finally {
    released.resolve();
  }
  await Promise.all([f.wait(legacyId!, 'ready'), f.wait(customId!, 'ready')]);
  expect(f.generations).toHaveLength(2);
});

it('does not advertise or dispatch workbench segments through a custom TTS route', async () => {
  const f = await fixture();
  const { modelRef, requestId, voiceRef, mode } = f.body;
  const models = await (await f.request('/api/v1/audio/models?operation=tts')).json();
  const item = models.items.find((entry: { modelRef: string }) => entry.modelRef === modelRef);
  expect(item.parameters).not.toHaveProperty('supportsSegmentedSynthesis');
  const response = await f.request('/api/v1/audio/jobs', 'POST', {
    modelRef,
    requestId,
    voiceRef,
    mode,
    parameters: { format: 'mp3' },
    segments: [
      { text: '你好', emotion: 'happy' },
      { text: '再见', emotion: 'sad' },
    ],
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: 'AUDIO_PARAMETERS_INVALID' } });
  expect(f.generations).toEqual([]);
});
