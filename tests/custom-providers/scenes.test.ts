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
import type { withPublicHttps } from '../../src/integrations/outbound/http.ts';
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

async function fixture(whitelist = true) {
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
  const bridge = createProviderBridge(f.provider, f.providerStore, custom, whitelist, false);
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
  const handler = createCustomProviderHandler(f.custom, async () => f.actor, [], {
    ...f.bridge,
    audioGenerationEnabled: false,
  });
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
  const last = await f.model(custom.id, 'user/arbitrary-upscale', {
    driver: 'vidu-images',
    displayName: 'Default upscale display',
    isDefault: true,
  });
  await f.model(custom.id, 'PLATFORM/MAIN', {
    driver: 'volcengine-ark-images',
    displayName: 'Main slot display',
  });
  const queries = [
    vi.spyOn(f.custom, 'policy'),
    vi.spyOn(f.custom, 'listProviders'),
    vi.spyOn(f.custom, 'listAllModels'),
    vi.spyOn(f.custom, 'activeDefaults'),
    vi.spyOn(f.providerStore, 'catalogState'),
  ];
  const bindingRead = vi.spyOn(f.providerStore, 'readSceneBindingState');
  const initialSnapshot = await resolved(f, upscale);
  expect(bindingRead).toHaveBeenCalledTimes(2);
  bindingRead.mockRestore();
  for (const query of queries) {
    expect(query).not.toHaveBeenCalled();
    query.mockRestore();
  }
  expect(initialSnapshot.candidates.map(({ modelId, priority }) => [modelId, priority])).toEqual(
    ids.map((id, priority) => [id, priority]),
  );
  expect(initialSnapshot.providerConfigId).toBe((await f.bridge.get(f.actor))!.id);
  expect(
    initialSnapshot.candidates.every(({ modelRef }) => modelRef.startsWith('onelink:model:')),
  ).toBe(true);
  expect((await sceneCatalog(f))[upscale]).toEqual({
    available: true,
    supportedSizes: ['2K', '3K', '4K'],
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
  ).toEqual([[last.modelRef, 0, false]]);
  expect((await sceneCatalog(f))[upscale]).toEqual({
    available: true,
    supportedSizes: ['2K', '4K'],
    resolvedSource: {
      providerKind: 'custom',
      providerName: 'Gateway Display',
      modelName: 'Default upscale display',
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
      isDefault: sceneKey !== expand,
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

it.each([true, false])(
  'uses the effective image default independently of platform slots with whitelist %s',
  async (whitelist) => {
    const f = await fixture(whitelist);
    await f.setPolicy(true);
    for (const scene of [inpaint, upscale])
      await f.bind(scene, [
        {
          ...findFixtureRoute(
            scene === inpaint ? 'gpt-image-2' : 'doubao-seedream-4.5',
            'image.generate',
          ),
          rawModelId: scene + '/backend-primary',
        },
        {
          ...findFixtureRoute(
            scene === inpaint ? 'gpt-image-2' : 'doubao-seedream-4.5',
            'image.generate',
          ),
          rawModelId: scene + '/backend-backup',
        },
      ]);
    const matching = await f.card('Matching non-default', -20);
    await f.model(matching.id, inpaint + '/backend-primary');
    const older = await f.card('Default card', 0, { apiKey: 'default-scene-key' });
    const current = await f.model(older.id, 'user/unrelated-image-name', {
      displayName: 'Image default display',
      isDefault: true,
    });
    await f.model(older.id, inpaint + '/backend-backup');
    const later = await f.card('Later default card', 50);
    const replacement = await f.model(later.id, 'user/another-name');

    const selected = async () => {
      for (const scene of [inpaint, upscale]) {
        const snapshot = await resolved(f, scene);
        expect(snapshot.providerConfigId).toBe(older.id);
        expect(
          snapshot.candidates.map(({ modelRef, priority, isFallback }) => [
            modelRef,
            priority,
            isFallback,
          ]),
        ).toEqual([[current.modelRef, 0, false]]);
        expect(f.bridge.openImageSnapshot(f.owner, snapshot)).toBe('default-scene-key');
        expect((await sceneCatalog(f))[scene]).toMatchObject({
          available: true,
          resolvedSource: {
            providerKind: 'custom',
            providerName: older.displayName,
            modelName: current.displayName,
          },
        });
      }
    };
    await f.setOneLinkEnabled(false);
    await selected();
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
    await f.custom.patchModel(f.owner, later.id, replacement.modelKey, { isDefault: true });
    for (const scene of [inpaint, upscale]) {
      const next = await resolved(f, scene);
      expect(next.providerConfigId).toBe(later.id);
      expect(next.candidates.map(({ modelRef }) => modelRef)).toEqual([replacement.modelRef]);
    }
    await f.custom.patchProvider(f.owner, later.id, later.revision, { enabled: false });
    await selected();
    await f.setPolicy(false);
    await unavailable(f, inpaint, 'PROVIDER_AUTH_REJECTED');
    await f.setOneLinkEnabled(false);
    await unavailable(f, inpaint, 'PROVIDER_DISABLED');
  },
);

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
  await f.model(wrong.id, 'catalog/upscale', { driver: 'kling-images' });
  await f.model(wrong.id, 'catalog/inpaint', { driver: 'volcengine-ark-images' });
  await f.model(wrong.id, 'catalog/expand', { driver: 'kling-images' });
  for (const scene of [upscale, inpaint, expand])
    await unavailable(f, scene, 'SCENE_CUSTOM_PROVIDER_UNSUPPORTED');

  const right = await f.card('Native gateway', 1, {
    baseUrl: baseUrl + '/native',
    apiKey: 'native-scene-key',
    authMode: 'x-api-key',
  });
  const scale = await f.model(right.id, 'api/upscale', { driver: 'vidu-images', isDefault: true });
  const mask = await f.model(right.id, 'api/inpaint', { driver: 'openai-images' });
  const outpaint = await f.model(right.id, 'user/omni-expander', {
    driver: 'kling-images',
    operation: 'image.outpaint',
  });
  const scaleSnapshot = await resolved(f, upscale);
  await unavailable(f, inpaint, 'SCENE_CUSTOM_PROVIDER_UNSUPPORTED');
  await f.custom.patchModel(f.owner, right.id, mask.modelKey, { isDefault: true });
  const maskSnapshot = await resolved(f, inpaint);
  const expansionSnapshot = await resolved(f, expand);
  expect(expansionSnapshot.candidates).toHaveLength(1);
  expect(expansionSnapshot.candidates[0]).toMatchObject({ priority: 0, isFallback: false });
  await f.custom.patchModel(f.owner, right.id, scale.modelKey, { isDefault: true });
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
    model_name: 'user/omni-expander',
    left_expansion_ratio: 1 / 3,
  });
  await f.setPolicy(true, false);
  for (const scene of [upscale, inpaint, expand])
    await unavailable(f, scene, 'SCENE_CUSTOM_PROVIDER_UNSUPPORTED');
  await f.setPolicy(false);
  await unavailable(f, expand, 'PROVIDER_DISABLED');
  expect(f.oneLinkWire).not.toHaveBeenCalled();
});

it('keeps a custom inpaint rejection on its single default without trying other models or cards', async () => {
  const f = await fixture();
  const maskBytes = await sharp({
    create: { width: 3, height: 2, channels: 4, background: '#00000000' },
  })
    .png()
    .toBuffer();
  const scope =
    '\r\n\r\n严格仅在蒙版透明区域内执行上述修改，使修改内容在尺寸、透视、光影与材质上和原图自然协调；蒙版外的所有区域（包括画面的其他人物、视角与背景）必须与原图保持完全一致，不得改动。';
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
      prompt,
      fidelity: multipart.get('input_fidelity'),
      mask:
        mask instanceof File
          ? {
              type: mask.type,
              pixels: await sharp(Buffer.from(await mask.arrayBuffer()))
                .raw()
                .toBuffer(),
            }
          : null,
    });
    if (prompt === 'single rejected' + scope)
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
  const main = await f.model(cardA.id, 'card-a/main', { isDefault: true });
  await f.model(cardA.id, 'card-a/backup');
  const cardB = await f.card('Card B', 1, { baseUrl: baseUrl + '/b/v1', apiKey: 'card-b-key' });
  await f.model(cardB.id, 'platform/third');
  const selected = await resolved(f, inpaint);
  expect(selected.providerConfigId).toBe(cardA.id);
  expect(selected.candidates.map(({ modelRef, priority }) => [modelRef, priority])).toEqual([
    [main.modelRef, 0],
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
  const first = await submit('successful default');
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
    modelRef: main.modelRef,
    endpoint: { baseUrl: cardA.baseUrl, authMode: 'bearer', allowLoopback: true },
  });
  expect(rows[0]?.command.sceneRouting?.candidates.map(({ modelRef }) => modelRef)).toEqual([
    main.modelRef,
  ]);
  expect(rows[0]?.command.sceneRouting?.candidateIndex).toBe(0);
  expect(JSON.stringify(first)).not.toMatch(/ciphertext|endpoint|card-a-key/);

  const requestId = randomUUID();
  const exhausted = await submit('single rejected', requestId);
  await vi.waitFor(async () => {
    expect(await service.getImage(f.actor, exhausted.jobId)).toMatchObject({
      status: 'rejected',
      errorCode: 'IMAGE_LIMITED',
    });
  });
  expect(await submit('single rejected', requestId)).toMatchObject({
    jobId: exhausted.jobId,
    status: 'rejected',
  });
  expect(observed).toEqual(
    ['successful default', 'single rejected'].map((prompt) => ({
      method: 'POST',
      path: '/a/v1/images/edits',
      auth: 'Bearer card-a-key',
      mask: { type: 'image/png', pixels: Buffer.alloc(3 * 2 * 4, Buffer.from([255, 255, 255, 0])) },
      model: 'card-a/main',
      prompt: prompt + scope,
      fidelity: 'high',
    })),
  );
  expect(f.oneLinkWire).not.toHaveBeenCalled();
});

it('checks only the effective default when non-default OpenAI models could serve other scenes', async () => {
  const f = await fixture();
  await f.setPolicy(true);
  await f.setOneLinkEnabled(false);
  for (const scene of [upscale, inpaint])
    await f.bind(scene, [
      {
        ...findFixtureRoute(
          scene === inpaint ? 'gpt-image-2' : 'doubao-seedream-4.5',
          'image.generate',
        ),
        rawModelId: scene + '/bound-image',
      },
    ]);
  await f.bind(expand, [makeKlingExpandRoute('platform/kling-v3')]);
  const card = await f.card('Default gateway', 0);
  const defaultModel = await f.model(card.id, 'user/seedream', {
    driver: 'volcengine-ark-images',
    isDefault: true,
  });
  await f.model(card.id, inpaint + '/bound-image');
  const other = await f.card('Other capable gateway', 1);
  await f.model(other.id, 'platform/kling-v3');
  const snapshot = await resolved(f, upscale);
  expect(snapshot.candidates).toHaveLength(1);
  expect(snapshot.candidates[0]?.modelRef).toBe(defaultModel.modelRef);
  expect((await sceneCatalog(f))[upscale]).toMatchObject({
    available: true,
    resolvedSource: { modelName: defaultModel.displayName },
  });
  for (const scene of [inpaint, expand]) {
    await unavailable(f, scene, 'SCENE_CUSTOM_PROVIDER_UNSUPPORTED');
    expect((await sceneCatalog(f))[scene]).toEqual({
      available: false,
      reason: 'SCENE_CUSTOM_PROVIDER_UNSUPPORTED',
    });
  }
  await f.custom.patchModel(f.owner, card.id, defaultModel.modelKey, { isDefault: false });
  for (const scene of [upscale, inpaint, expand])
    await unavailable(f, scene, 'SCENE_CUSTOM_PROVIDER_UNSUPPORTED');
});

it('uses the default OpenAI model for synchronous outpaint and sends the pixel geometry in multipart', async () => {
  const f = await fixture();
  const captured: unknown[] = [];
  const { baseUrl, requests } = await imageSupplier(async (request) => {
    const form = await new Response(request.body, {
      headers: { 'Content-Type': request.headers['content-type'] ?? '' },
    }).formData();
    const image = form.get('image');
    captured.push({
      model: form.get('model'),
      geometry: JSON.parse(String(form.get('geometry'))),
      image: image instanceof File ? Buffer.from(await image.arrayBuffer()) : null,
    });
    return { json: { data: [{ b64_json: f.bytes.toString('base64') }] } };
  });
  await f.setPolicy(true, true);
  await f.setOneLinkEnabled(false);
  await f.bind(expand, [makeKlingExpandRoute('platform/kling-v3')]);
  const card = await f.card('OpenAI gateway', 0, { baseUrl: baseUrl + '/v1' });
  const model = await f.model(card.id, 'user/omni', { isDefault: true });
  const snapshot = await resolved(f, expand);
  expect(snapshot.candidates).toHaveLength(1);
  expect(snapshot.candidates[0]).toMatchObject({
    modelRef: model.modelRef,
    priority: 0,
    isFallback: false,
    route: {
      requiresAsync: false,
      paramSpec: {
        supportedOperations: ['generate', 'edit', 'outpaint'],
        allowOutpaintGeometry: true,
      },
    },
  });
  expect((await sceneCatalog(f))[expand]).toEqual({
    available: true,
    resolvedSource: {
      providerKind: 'custom',
      providerName: card.displayName,
      modelName: model.displayName,
    },
  });
  const service = await f.start();
  const source = await f.addImageSource();
  const geometry = { left: 1, top: 0, right: 2, bottom: 0 };
  const job = await service.createImage(
    f.actor,
    randomUUID(),
    { kind: 'scene', sceneKey: expand },
    {
      prompt: 'expand default image',
      imageAssetIds: [source.assetId],
      geometry,
    },
    'workbench',
  );
  await vi.waitFor(async () => {
    expect(await service.getImage(f.actor, job.jobId)).toMatchObject({
      status: 'completed',
      assetIds: [expect.any(String)],
    });
  });
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ method: 'POST', path: '/v1/images/edits' });
  expect(captured).toEqual([{ model: 'user/omni', geometry, image: f.bytes }]);
  const { rows } = await f.pool.query<Pick<GenerationExecution, 'command'>>(
    'SELECT command FROM mio_image_jobs WHERE id=$1',
    [job.jobId],
  );
  expect(rows[0]?.command.input).toMatchObject({ operation: 'outpaint', geometry });
  expect(rows[0]?.command.input.async).not.toBe(true);
  expect(f.oneLinkWire).not.toHaveBeenCalled();
});

it('takes the first valid dedicated expansion by card and model creation order before the image default', async () => {
  const f = await fixture();
  await f.setPolicy(true);
  await f.setOneLinkEnabled(false);
  await f.bind(expand, [makeKlingExpandRoute('platform/kling-v3')]);
  const defaultCard = await f.card('Image default card', -20);
  const imageDefault = await f.model(defaultCard.id, 'user/image-default', { isDefault: true });
  const disabled = await f.card('Disabled expansion card', -10, { enabled: false });
  await f.model(disabled.id, 'disabled/expansion', {
    driver: 'kling-images',
    operation: 'image.outpaint',
  });
  const earlier = await f.card('Earlier expansion card', 0);
  const stopped = await f.model(earlier.id, 'stopped/expansion', {
    driver: 'kling-images',
    operation: 'image.outpaint',
    enabled: false,
  });
  const invalid = await f.model(earlier.id, 'invalid/expansion', {
    driver: 'kling-images',
    operation: 'image.outpaint',
  });
  // A persisted declaration without its async query path cannot serve the scene.
  await f.pool.query(
    'UPDATE mio_custom_provider_models SET query_path_template=NULL WHERE model_key=$1',
    [invalid.modelKey],
  );
  const first = await f.model(earlier.id, 'user/omni-first', {
    driver: 'kling-images',
    operation: 'image.outpaint',
  });
  const second = await f.model(earlier.id, 'platform/kling-v3', {
    driver: 'kling-images',
    operation: 'image.outpaint',
  });
  const later = await f.card('Later expansion card', 0);
  const third = await f.model(later.id, 'user/omni-later', {
    driver: 'kling-images',
    operation: 'image.outpaint',
  });
  for (const expected of [first, second, third]) {
    const snapshot = await resolved(f, expand);
    expect(snapshot.candidates).toHaveLength(1);
    expect(snapshot.candidates[0]).toMatchObject({
      modelRef: expected.modelRef,
      priority: 0,
      isFallback: false,
    });
    expect((await sceneCatalog(f))[expand]).toMatchObject({
      available: true,
      resolvedSource: { modelName: expected.displayName },
    });
    await f.custom.patchModel(f.owner, expected.providerId, expected.modelKey, { enabled: false });
  }
  const fallback = await resolved(f, expand);
  expect(fallback.candidates.map(({ modelRef }) => modelRef)).toEqual([imageDefault.modelRef]);
  await f.custom.patchModel(f.owner, earlier.id, stopped.modelKey, { enabled: true });
  expect((await resolved(f, expand)).candidates.map(({ modelRef }) => modelRef)).toEqual([
    stopped.modelRef,
  ]);
});
