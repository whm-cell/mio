import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import sharp from 'sharp';
import { expect, it, onTestFinished, vi } from 'vitest';
import { adminSchemaSQL } from '../../src/admin/schema.ts';
import { createAdminStore } from '../../src/admin/store.ts';
import { createProviderBridge } from '../../src/custom-providers/bridge/index.ts';
import type {
  CreateCustomModel,
  CreateCustomProvider,
} from '../../src/custom-providers/storage/contracts.ts';
import { createCustomProviderHandler } from '../../src/custom-providers/http.ts';
import { createCustomProviderStore } from '../../src/custom-providers/storage/index.ts';
import { writeCustomProviderPolicy } from '../../src/custom-providers/storage/policy.ts';
import { customProviderSchemaSQL } from '../../src/custom-providers/storage/schema.ts';
import type {
  GenerationExecution,
  ImageBusinessHistory,
} from '../../src/generations/image/execution.ts';
import type { withPublicHttps } from '../../src/integrations/onelink/public-https.ts';
import type { ModelRouteInput, ProviderPrincipal } from '../../src/providers/contracts.ts';
import { findDynamicSceneDefinition } from '../../src/providers/scene-routing.ts';
import { generationFixture } from '../generations/fixture.ts';
import {
  findFixtureRoute,
  makeKlingExpandRoute,
} from '../providers/fixtures/onelink-routes-fixture.ts';
import { listenLoopback } from '../support/http-server.ts';
import { imageSupplier } from './image-supplier.ts';

const upscale = 'image.smart_upscale';
const inpaint = 'image.inpaint';
const expand = 'image.outpaint';
const resultUrl = 'https://scene-result.invalid/fixture.png';
const onelinkSource = { providerKind: 'onelink', providerName: 'OneLinkAI' };

async function fixture() {
  const f = await generationFixture();
  let customStore: Awaited<ReturnType<typeof createCustomProviderStore>> | undefined;
  let adminStore: Awaited<ReturnType<typeof createAdminStore>> | undefined;
  onTestFinished(async () => {
    try {
      await f.stop();
    } finally {
      vi.unstubAllGlobals();
      try {
        await Promise.all([adminStore?.close(), customStore?.close()]);
      } finally {
        await f.close();
      }
    }
  });
  await f.pool.query(customProviderSchemaSQL);
  await f.pool.query(adminSchemaSQL);
  const custom = (customStore = await createCustomProviderStore({
    databaseURL: f.database.url,
    masterKey: randomBytes(32),
    masterKeyId: 'image-scene-test',
  }));
  const admin = (adminStore = await createAdminStore({
    databaseURL: f.database.url,
    allowedOrigins: [],
  }));
  const now = new Date().toISOString();
  const actor = {
    id: randomUUID(),
    username: 'scene-admin',
    isSuperAdmin: true,
    createdAt: now,
    updatedAt: now,
  };
  const bridge = createProviderBridge(f.provider, f.providerStore, custom, true, false);
  const owner = f.actor.userId;
  const setPolicy = async (enabled: boolean, allowLoopback = false) => {
    const { revision } = await custom.policy();
    expect(
      await writeCustomProviderPolicy(f.pool, {
        expectedRevision: revision,
        enabled,
        allowLoopback,
        updatedBy: 'scene-test-admin',
      }),
    ).toMatchObject({ enabled, allowLoopback });
  };
  const setBinding = async (
    sceneKey: string,
    primaryModelId: string | null,
    fallbackModelIds: string[],
    expectedRevision: number,
    enabled: boolean,
  ) =>
    admin.updateDynamicScene(actor, findDynamicSceneDefinition(sceneKey)!, {
      expectedRevision,
      enabled,
      primaryModelId,
      fallbackModelIds,
    });
  const bind = async (sceneKey: string, routes: readonly ModelRouteInput[]) => {
    await f.provider.importRoutes(routes);
    const [primary, ...fallbacks] = routes;
    return setBinding(
      sceneKey,
      primary!.rawModelId,
      fallbacks.map((route) => route.rawModelId),
      0,
      true,
    );
  };
  const card = (
    displayName: string,
    sortOrder: number,
    input: Partial<CreateCustomProvider> = {},
  ) =>
    custom.createProvider(owner, {
      displayName,
      sortOrder,
      baseUrl: 'https://scene-gateway.invalid/v1',
      apiKey: 'synthetic-scene-key',
      authMode: 'bearer',
      defaultProtocol: 'openai-chat',
      ...input,
    });
  const model = async (
    providerId: string,
    rawModelId: string,
    values: Partial<CreateCustomModel> = {},
  ) =>
    (
      await custom.createModel(owner, providerId, {
        rawModelId,
        usage: 'image',
        driver: 'openai-images',
        operation: 'image.generate',
        ...values,
      })
    ).model;
  const setOneLinkEnabled = async (enabled: boolean) =>
    bridge.settings(f.actor, (await bridge.get(f.actor))!.revision, { enabled });
  const oneLinkWire = vi
    .fn<typeof fetch>()
    .mockRejectedValue(new Error('unexpected OneLink request'));
  const download: typeof withPublicHttps = async (url, signal, consume) => {
    signal.throwIfAborted();
    if (url.href !== resultUrl) throw new Error('unexpected image download');
    return consume(new Response(f.bytes));
  };
  const start = () => {
    vi.stubGlobal('fetch', oneLinkWire);
    return f.start({ download }, () => bridge);
  };
  return {
    ...f,
    admin,
    custom,
    owner,
    bridge,
    setPolicy,
    bind,
    setBinding,
    card,
    model,
    setOneLinkEnabled,
    oneLinkWire,
    start,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function resolved(f: Fixture, sceneKey: string) {
  const resolution = await f.bridge.resolveSceneRouteCandidates(f.actor, sceneKey);
  expect(resolution.ok).toBe(true);
  if (!resolution.ok) throw new Error(resolution.code);
  const snapshot = await f.bridge.snapshotSceneImage(f.actor, sceneKey);
  expect(snapshot.bindingRevision).toBe(resolution.revision);
  expect(
    snapshot.candidates.map(({ modelId, modelKey, modelRef, priority, isFallback }) => ({
      rawModelId: modelId,
      modelKey,
      modelRef,
      priority,
      isFallback,
    })),
  ).toEqual(
    resolution.candidates.map(({ rawModelId, modelKey, modelRef, priority, isFallback }) => ({
      rawModelId,
      modelKey,
      modelRef,
      priority,
      isFallback,
    })),
  );
  if (snapshot.providerKind === 'custom') {
    expect(snapshot.candidates.map(({ route }) => route)).toEqual(
      resolution.candidates.map(({ route }) => route),
    );
  }
  return snapshot;
}

async function unavailable(
  f: Fixture,
  scene: string,
  code: string,
  actor: ProviderPrincipal = f.actor,
  status = 409,
) {
  expect(await f.bridge.resolveSceneRouteCandidates(actor, scene)).toEqual({ ok: false, code });
  await expect(f.bridge.snapshotSceneImage(actor, scene)).rejects.toMatchObject({ status, code });
  expect((await f.bridge.models(actor)).scenes[scene]).toEqual({ available: false, reason: code });
}

async function sceneCatalog(f: Fixture) {
  const handler = createCustomProviderHandler(f.custom, async () => f.actor, [], f.bridge);
  const server = createServer((request, response) => void handler(request, response));
  const { port } = await listenLoopback(server);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/providers/models?category=chat`);
    expect(response.status).toBe(200);
    return (await response.json()).scenes as Record<string, unknown>;
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

it('uses the live six-slot OneLink binding first and keeps custom fallback behind the scene switch', async () => {
  const f = await fixture();
  await unavailable(f, upscale, 'SCENE_NOT_ENABLED');
  await unavailable(
    f,
    upscale,
    'PROVIDER_NOT_CONFIGURED',
    { userId: randomUUID(), sessionId: 'absent' },
    404,
  );
  await f.setPolicy(true);
  await unavailable(f, upscale, 'SCENE_NOT_ENABLED');
  await f.card('Inactive gateway', -1, { enabled: false });
  await unavailable(f, upscale, 'SCENE_NOT_ENABLED');

  const ids = ['main', 'second', 'third', 'fourth', 'fifth', 'last'].map((id) => 'platform/' + id);
  const template = findFixtureRoute('doubao-seedream-4.5', 'image.generate');
  const initial = await f.bind(
    upscale,
    ids.map((rawModelId) => ({ ...template, rawModelId })),
  );
  const custom = await f.card('Gateway Display', 0);
  const last = await f.model(custom.id, 'other/supplier/LAST', {
    driver: 'vidu-images',
    displayName: 'Last slot display',
  });
  const main = await f.model(custom.id, 'PLATFORM/MAIN', {
    driver: 'volcengine-ark-images',
    displayName: 'Main slot display',
  });
  const initialSnapshot = await resolved(f, upscale);
  expect(initialSnapshot.candidates.map(({ modelId, priority }) => [modelId, priority])).toEqual(
    ids.map((id, priority) => [id, priority]),
  );
  expect(initialSnapshot.providerConfigId).toBe((await f.bridge.get(f.actor))!.id);
  expect(
    initialSnapshot.candidates.every(({ modelRef }) => modelRef.startsWith('onelink:model:')),
  ).toBe(true);
  expect((await sceneCatalog(f))[upscale]).toEqual({
    available: true,
    supportedSizes: ['2K', '4K'],
    resolvedSource: onelinkSource,
  });

  const reversed = [...ids].reverse();
  const updated = await f.setBinding(
    upscale,
    reversed[0]!,
    reversed.slice(1),
    initial.revision,
    true,
  );
  expect((await resolved(f, upscale)).candidates.map(({ modelId }) => modelId)).toEqual(reversed);

  const closed = await f.setBinding(
    upscale,
    reversed[0]!,
    reversed.slice(1),
    updated.revision,
    false,
  );
  await unavailable(f, upscale, 'SCENE_NOT_ENABLED');
  expect((await sceneCatalog(f))[upscale]).toEqual({
    available: false,
    reason: 'SCENE_NOT_ENABLED',
  });
  await f.setOneLinkEnabled(false);
  await unavailable(f, upscale, 'SCENE_NOT_ENABLED');
  const reopened = await f.setBinding(
    upscale,
    reversed[0]!,
    reversed.slice(1),
    closed.revision,
    true,
  );
  const fallback = await resolved(f, upscale);
  expect(fallback).toMatchObject({
    providerKind: 'custom',
    providerConfigId: custom.id,
    bindingRevision: reopened.revision,
    endpoint: { baseUrl: custom.baseUrl, authMode: 'bearer', allowLoopback: false },
  });
  expect(
    fallback.candidates.map(({ modelRef, priority, isFallback }) => [
      modelRef,
      priority,
      isFallback,
    ]),
  ).toEqual([
    [last.modelRef, 0, false],
    [main.modelRef, 5, true],
  ]);
  expect((await sceneCatalog(f))[upscale]).toEqual({
    available: true,
    supportedSizes: ['2K', '3K', '4K'],
    resolvedSource: {
      providerKind: 'custom',
      providerName: 'Gateway Display',
      modelName: 'Last slot display',
    },
  });

  await f.setBinding(upscale, null, [], reopened.revision, false);
  await unavailable(f, upscale, 'SCENE_NOT_ENABLED');
});

it.each([upscale, inpaint, expand])(
  'blocks missing and disabled %s bindings even with an eligible same-name custom model',
  async (sceneKey) => {
    const f = await fixture();
    await f.setPolicy(true);
    await f.setOneLinkEnabled(false);
    const card = await f.card('Eligible scene card', 0);
    await f.model(card.id, 'catalog/eligible', {
      driver:
        sceneKey === expand
          ? 'kling-images'
          : sceneKey === upscale
            ? 'vidu-images'
            : 'openai-images',
      operation: sceneKey === expand ? 'image.outpaint' : 'image.generate',
    });
    await unavailable(f, sceneKey, 'SCENE_NOT_ENABLED');
    expect((await sceneCatalog(f))[sceneKey]).toEqual({
      available: false,
      reason: 'SCENE_NOT_ENABLED',
    });
    const route =
      sceneKey === expand
        ? makeKlingExpandRoute('catalog/eligible')
        : {
            ...findFixtureRoute(
              sceneKey === upscale ? 'doubao-seedream-4.5' : 'gpt-image-2',
              'image.generate',
            ),
            rawModelId: 'catalog/eligible',
          };
    const binding = await f.bind(sceneKey, [route]);
    expect((await resolved(f, sceneKey)).providerConfigId).toBe(card.id);
    await f.setBinding(sceneKey, 'catalog/eligible', [], binding.revision, false);
    await unavailable(f, sceneKey, 'SCENE_NOT_ENABLED');
    expect((await sceneCatalog(f))[sceneKey]).toEqual({
      available: false,
      reason: 'SCENE_NOT_ENABLED',
    });
    await f.setPolicy(false);
    await unavailable(f, sceneKey, 'PROVIDER_DISABLED');
    await f.setPolicy(true);
    await f.custom.patchProvider(f.owner, card.id, card.revision, { enabled: false });
    await unavailable(f, sceneKey, 'PROVIDER_DISABLED');
  },
);

it('chooses the first eligible card by sort order and creation time, preferring exact ID to a final-segment match', async () => {
  const f = await fixture();
  await f.setPolicy(true);
  const maskRoute = findFixtureRoute('gpt-image-2', 'image.generate');
  await f.bind(inpaint, [
    { ...maskRoute, rawModelId: 'Platform/Mask.+Primary' },
    { ...maskRoute, rawModelId: 'Platform/team/Alternate' },
  ]);
  const higherSort = await f.card('Earlier creation but higher order', 50);
  await f.model(higherSort.id, 'Platform/Mask.+Primary');
  const disabled = await f.card('Disabled card', -30, { enabled: false });
  await f.model(disabled.id, 'Platform/Mask.+Primary');
  const near = await f.card('No exact literal match', -20);
  await f.model(near.id, 'Mirror/MaskZZPrimary');
  const disabledModel = await f.card('Card with disabled model', -10);
  await f.model(disabledModel.id, 'Platform/Mask.+Primary', { enabled: false });
  const older = await f.card('Older qualifying card', 0, { apiKey: 'older-scene-key' });
  await f.model(older.id, 'Mirror/Mask.+Primary');
  const exact = await f.model(older.id, 'pLATFORM/mASK.+pRIMARY', { displayName: 'Exact display' });
  const alternate = await f.model(older.id, 'Mirror/region/aLTERNATE');
  const newer = await f.card('Newer qualifying card', 0);
  const newerModel = await f.model(newer.id, 'Platform/Mask.+Primary');

  const selected = async () => {
    const snapshot = await resolved(f, inpaint);
    expect(snapshot.providerConfigId).toBe(older.id);
    expect(snapshot.candidates.map(({ modelRef, priority }) => [modelRef, priority])).toEqual([
      [exact.modelRef, 0],
      [alternate.modelRef, 1],
    ]);
    expect(f.bridge.openImageSnapshot(f.owner, snapshot)).toBe('older-scene-key');
  };

  await f.setOneLinkEnabled(false);
  await selected();
  expect((await f.bridge.models(f.actor, 'image')).scenes[inpaint]).toEqual({
    available: true,
    resolvedSource: {
      providerKind: 'custom',
      providerName: 'Older qualifying card',
      modelName: 'Exact display',
    },
  });

  await f.setOneLinkEnabled(true);
  const refresh = await f.providerStore.beginRefresh(f.owner);
  await f.providerStore.finishRefresh(
    f.owner,
    refresh,
    {
      credentialVersion: refresh.credential_version,
      refreshSeq: refresh.latest_refresh_seq,
      checkedAt: new Date().toISOString(),
      scope: 'models-only',
      status: 'failed',
      ids: [],
      error: 'UPSTREAM_AUTH_REJECTED',
    },
    [],
  );
  await selected();

  await f.custom.patchProvider(f.owner, older.id, older.revision, { enabled: false });
  const next = await resolved(f, inpaint);
  expect(next.providerConfigId).toBe(newer.id);
  expect(next.candidates.map(({ modelRef }) => modelRef)).toEqual([newerModel.modelRef]);

  await f.setPolicy(false);
  await unavailable(f, inpaint, 'PROVIDER_AUTH_REJECTED');
  await f.setOneLinkEnabled(false);
  await unavailable(f, inpaint, 'PROVIDER_DISABLED');
});

it('filters each scene by its native image capabilities and executes the native upscale and expansion paths', async () => {
  const f = await fixture();
  const { baseUrl, requests } = await imageSupplier(({ path }) => {
    switch (path) {
      case '/native/reference2image':
        return { json: { task_id: 'upscale-task' } };
      case '/native/tasks/upscale-task/creations':
        return {
          json: { task_id: 'upscale-task', state: 'success', creations: [{ url: resultUrl }] },
        };
      case '/native/images/editing/expand':
        return { json: { code: 0, data: { task_id: 'expand-task' } } };
      case '/native/images/editing/expand/expand-task':
        return {
          json: {
            code: 0,
            data: {
              task_id: 'expand-task',
              task_status: 'succeed',
              task_result: { images: [{ url: resultUrl }] },
            },
          },
        };
      default:
        return { status: 400, json: {} };
    }
  });
  await f.setPolicy(true, true);
  await f.setOneLinkEnabled(false);
  const scaleRoute = findFixtureRoute('doubao-seedream-4.5', 'image.generate');
  const maskRoute = findFixtureRoute('gpt-image-2', 'image.generate');
  await f.bind(upscale, [{ ...scaleRoute, rawModelId: 'catalog/upscale' }]);
  await f.bind(inpaint, [{ ...maskRoute, rawModelId: 'catalog/inpaint' }]);
  await f.bind(expand, [makeKlingExpandRoute('catalog/expand')]);

  const wrong = await f.card('Wrong protocol for each scene', 0, {
    baseUrl: baseUrl + '/wrong',
  });
  await f.model(wrong.id, 'catalog/upscale', {
    driver: 'kling-images',
    operation: 'image.outpaint',
  });
  await f.model(wrong.id, 'catalog/inpaint', { driver: 'volcengine-ark-images' });
  await f.model(wrong.id, 'catalog/expand', { driver: 'kling-images' });
  for (const scene of [upscale, inpaint, expand])
    await unavailable(f, scene, 'SCENE_CUSTOM_PROVIDER_UNSUPPORTED');

  const right = await f.card('Native gateway', 1, {
    baseUrl: baseUrl + '/native',
    apiKey: 'native-scene-key',
    authMode: 'x-api-key',
  });
  const scale = await f.model(right.id, 'api/upscale', { driver: 'vidu-images' });
  const mask = await f.model(right.id, 'api/inpaint', { driver: 'openai-images' });
  const outpaint = await f.model(right.id, 'api/expand', {
    driver: 'kling-images',
    operation: 'image.outpaint',
  });
  const [scaleSnapshot, maskSnapshot, expansionSnapshot] = await Promise.all(
    [upscale, inpaint, expand].map((scene) => resolved(f, scene)),
  );
  expect(scaleSnapshot?.candidates).toMatchObject([
    {
      modelRef: scale.modelRef,
      route: { paramSpec: { allowedSizes: ['1080p', '2K', '4K'], allowGenerateReferences: true } },
    },
  ]);
  expect(maskSnapshot?.candidates).toMatchObject([
    {
      modelRef: mask.modelRef,
      capabilityMetadata: { image: { mask: { format: 'png' } } },
    },
  ]);
  expect(expansionSnapshot?.candidates).toMatchObject([
    {
      modelRef: outpaint.modelRef,
      route: {
        submitPath: '/images/editing/expand',
        queryPathTemplate: '/images/editing/expand/{task_id}',
      },
      capabilityMetadata: {
        image: {
          modes: ['outpaint'],
          geometry: {
            unit: 'pixels',
            edges: expect.arrayContaining(['left', 'top', 'right', 'bottom']),
          },
        },
      },
    },
  ]);
  const catalog = await f.bridge.models(f.actor, 'image');
  expect(catalog.scenes[upscale]).toEqual({
    available: true,
    supportedSizes: ['2K', '4K'],
    resolvedSource: {
      providerKind: 'custom',
      providerName: right.displayName,
      modelName: scale.displayName,
    },
  });
  expect(catalog.items.some(({ modelRef }) => modelRef === outpaint.modelRef)).toBe(false);
  expect(
    (await f.bridge.listImageModels(f.actor)).some(
      ({ modelRef }) => modelRef === outpaint.modelRef,
    ),
  ).toBe(false);
  await expect(f.bridge.snapshotImage(f.actor, outpaint.modelRef)).rejects.toMatchObject({
    status: 409,
    code: 'MODEL_USAGE_UNSUPPORTED',
  });

  const service = await f.start();
  const source = await f.addImageSource();
  const input = { prompt: 'scene fixture', imageAssetIds: [source.assetId] };
  const scaleTarget = { kind: 'scene', sceneKey: upscale } as const;
  await expect(
    service.createImage(
      f.actor,
      randomUUID(),
      scaleTarget,
      {
        ...input,
        size: '3K',
        aspect_ratio: '1:1',
      },
      'workbench',
    ),
  ).rejects.toMatchObject({ status: 409, code: 'IMAGE_OPERATION_UNSUPPORTED' });
  const jobs = await Promise.all([
    service.createImage(
      f.actor,
      randomUUID(),
      scaleTarget,
      {
        ...input,
        size: '4K',
        aspect_ratio: '1:1',
      },
      'workbench',
    ),
    service.createImage(
      f.actor,
      randomUUID(),
      { kind: 'scene', sceneKey: expand },
      {
        ...input,
        geometry: { left: 1, top: 0, right: 0, bottom: 0 },
      },
      'workbench',
    ),
  ]);
  await vi.waitFor(
    async () => {
      for (const { jobId } of jobs) {
        expect(await service.getImage(f.actor, jobId)).toMatchObject({
          status: 'completed',
          assetIds: [expect.any(String)],
        });
      }
    },
    { timeout: 8000 },
  );
  expect(requests.map(({ method, path, headers }) => [method, path, headers['x-api-key']])).toEqual(
    expect.arrayContaining([
      ['POST', '/native/reference2image', 'native-scene-key'],
      ['GET', '/native/tasks/upscale-task/creations', 'native-scene-key'],
      ['POST', '/native/images/editing/expand', 'native-scene-key'],
      ['GET', '/native/images/editing/expand/expand-task', 'native-scene-key'],
    ]),
  );
  expect(requests).toHaveLength(4);
  const expansionPost = requests.find(({ path }) => path === '/native/images/editing/expand')!;
  expect(JSON.parse(expansionPost.body.toString())).toMatchObject({
    model_name: 'api/expand',
    left_expansion_ratio: 1 / 3,
  });
  await f.setPolicy(true, false);
  for (const scene of [upscale, inpaint, expand])
    await unavailable(f, scene, 'SCENE_CUSTOM_PROVIDER_UNSUPPORTED');
  await f.setPolicy(false);
  await unavailable(f, expand, 'PROVIDER_DISABLED');
  expect(f.oneLinkWire).not.toHaveBeenCalled();
});

it('retries a definite inpaint rejection on the same card only and stops after its frozen candidates are exhausted', async () => {
  const f = await fixture();
  const maskBytes = await sharp({
    create: { width: 3, height: 2, channels: 4, background: '#00000000' },
  })
    .png()
    .toBuffer();
  const observed: unknown[] = [];
  const { baseUrl } = await imageSupplier(async (request) => {
    const multipart = await new Response(request.body, {
      headers: { 'Content-Type': request.headers['content-type'] ?? '' },
    }).formData();
    const model = multipart.get('model');
    const mask = multipart.get('mask');
    const prompt = multipart.get('prompt');
    observed.push({
      method: request.method,
      path: request.path,
      auth: request.headers.authorization,
      model,
      mask:
        mask instanceof File
          ? { type: mask.type, bytes: Buffer.from(await mask.arrayBuffer()) }
          : null,
    });
    if (model === 'card-a/main' || prompt === 'exhaust card')
      return { status: 429, json: { error: { message: 'fixture rate limit' } } };
    return { json: { data: [{ b64_json: f.bytes.toString('base64') }] } };
  });
  await f.setPolicy(true, true);
  await f.setOneLinkEnabled(false);
  const route = findFixtureRoute('gpt-image-2', 'image.generate');
  const ids = ['platform/main', 'platform/backup', 'mirror/backup', 'platform/third'];
  await f.bind(
    inpaint,
    ids.map((rawModelId) => ({ ...route, rawModelId })),
  );

  const cardA = await f.card('Card A', 0, { baseUrl: baseUrl + '/a/v1', apiKey: 'card-a-key' });
  const main = await f.model(cardA.id, 'card-a/main');
  const backup = await f.model(cardA.id, 'card-a/backup');
  const cardB = await f.card('Card B', 1, { baseUrl: baseUrl + '/b/v1', apiKey: 'card-b-key' });
  await f.model(cardB.id, 'platform/third');
  const selected = await resolved(f, inpaint);
  expect(selected.providerConfigId).toBe(cardA.id);
  expect(selected.candidates.map(({ modelRef, priority }) => [modelRef, priority])).toEqual([
    [main.modelRef, 0],
    [backup.modelRef, 1],
  ]);

  const service = await f.start();
  const source = await f.addImageSource();
  const mask = await f.addImageSource(maskBytes);
  const history: ImageBusinessHistory = {
    displayPrompt: null,
    context: { contextType: 'drama_subject', projectId: randomUUID(), contextId: randomUUID() },
    sourceLabel: '局部重绘',
    sourceSnapshot: { name: 'fixture masked scene' },
  };
  const submit = (prompt: string, requestId = randomUUID()) =>
    service.createBusinessImage(
      f.actor,
      requestId,
      { kind: 'scene', sceneKey: inpaint },
      {
        prompt,
        imageAssetId: source.assetId,
        maskAssetId: mask.assetId,
        size: '2K',
        aspect_ratio: '1:1',
      },
      history,
    );
  const first = await submit('finish with backup');
  await vi.waitFor(async () => {
    expect(await service.getImage(f.actor, first.jobId)).toMatchObject({
      status: 'completed',
      assetIds: [expect.any(String)],
    });
  });
  const { rows } = await f.pool.query<Pick<GenerationExecution, 'admitted' | 'command'>>(
    'SELECT admitted,command FROM mio_image_jobs WHERE id=$1',
    [first.jobId],
  );
  expect(rows[0]?.admitted).toMatchObject({
    providerKind: 'custom',
    providerConfigId: cardA.id,
    modelRef: backup.modelRef,
    endpoint: { baseUrl: cardA.baseUrl, authMode: 'bearer', allowLoopback: true },
  });
  expect(rows[0]?.command.sceneRouting?.candidates.map(({ modelRef }) => modelRef)).toEqual([
    main.modelRef,
    backup.modelRef,
  ]);
  expect(rows[0]?.command.sceneRouting?.candidateIndex).toBe(1);
  expect(JSON.stringify(first)).not.toMatch(/ciphertext|endpoint|card-a-key/);

  const requestId = randomUUID();
  const exhausted = await submit('exhaust card', requestId);
  await vi.waitFor(async () => {
    expect(await service.getImage(f.actor, exhausted.jobId)).toMatchObject({
      status: 'rejected',
      errorCode: 'IMAGE_LIMITED',
    });
  });
  expect(await submit('exhaust card', requestId)).toMatchObject({
    jobId: exhausted.jobId,
    status: 'rejected',
  });
  expect(observed).toEqual(
    ['card-a/main', 'card-a/backup', 'card-a/main', 'card-a/backup'].map((model) => ({
      method: 'POST',
      path: '/a/v1/images/edits',
      auth: 'Bearer card-a-key',
      mask: { type: 'image/png', bytes: maskBytes },
      model,
    })),
  );
  expect(f.oneLinkWire).not.toHaveBeenCalled();
});
