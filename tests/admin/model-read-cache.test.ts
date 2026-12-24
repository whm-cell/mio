import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createAdminService } from '../../src/admin/service.ts';
import { AdminStore } from '../../src/admin/store.ts';
import { createHomeExamples } from '../../src/home-examples/service.ts';
import { modelReference } from '../../src/providers/catalog.ts';
import { libraryFixture } from '../asset-library/fixture.ts';
import {
  findFixtureRoute,
  makeChatRouteFixture,
} from '../providers/fixtures/onelink-routes-fixture.ts';
import { providerSqlFixture } from '../providers/fixtures/provider-sql-fixture.ts';

it('coalesces concurrent admin model reads, isolates filters, and hits zero SQL when warm', async () => {
  const f = await providerSqlFixture(['batch-a', 'batch-b']);
  const unifiedSpy = vi.spyOn(f.admin, 'readUnifiedModelSources');
  const dynamicSpy = vi.spyOn(f.admin, 'listDynamicScenes');
  const templatesSpy = vi.spyOn(f.admin, 'listTemplates');
  const candidatesSpy = vi.spyOn(f.admin, 'readCachedDiscoveryCandidates');

  const [all, filtered] = await Promise.all([
    f.adminService.listModels({}),
    f.adminService.listModels({ q: 'batch-a' }),
  ]);
  expect(all.items.map((item) => item.rawModelId)).toEqual(['batch-a', 'batch-b']);
  expect(filtered.items.map((item) => item.rawModelId)).toEqual(['batch-a']);
  expect(unifiedSpy).toHaveBeenCalledTimes(1);

  const filteredAgain = await f.adminService.listModels({
    originSource: 'route-import',
    category: 'chat',
    status: 'enabled',
    visibility: 'visible',
  });
  expect(filteredAgain.items.map((item) => item.rawModelId)).toEqual(['batch-a', 'batch-b']);
  expect(unifiedSpy).toHaveBeenCalledTimes(1);

  const [scenesA, scenesB] = await Promise.all([
    f.adminService.listDynamicModels(),
    f.adminService.listDynamicModels(),
  ]);
  expect(scenesA.items.length).toBeGreaterThan(0);
  expect(scenesB).toEqual(scenesA);
  expect(await f.adminService.listDynamicModels()).toEqual(scenesA);
  expect(dynamicSpy).toHaveBeenCalledTimes(1);

  const [tplA, tplB] = await Promise.all([
    f.adminService.listTemplates(),
    f.adminService.listTemplates(),
  ]);
  expect(tplB).toEqual(tplA);
  expect(await f.adminService.listTemplates()).toEqual(tplA);
  expect(templatesSpy).toHaveBeenCalledTimes(1);

  const [candA, candB] = await Promise.all([
    f.adminService.listDiscoveryCandidates(),
    f.adminService.listDiscoveryCandidates(),
  ]);
  expect(candB).toEqual(candA);
  expect(await f.adminService.listDiscoveryCandidates()).toEqual(candA);
  expect(candidatesSpy).toHaveBeenCalledTimes(1);
});

it('invalidates admin caches immediately after admin and provider mutations', async () => {
  const f = await providerSqlFixture(['model-alpha']);
  const discoveredIds = ['probe-fresh-1'];
  const ownPool = new Pool({ connectionString: f.database.url, max: 4 });
  const ownAdmin = new AdminStore(
    ownPool,
    null,
    false,
    null,
    { revision: 0, retentionDays: null },
    { revision: 0, quotaBytes: 5_368_709_120, warningAvailableBytes: 1_073_741_824 },
  );
  const adminService = createAdminService(
    ownAdmin,
    f.service,
    f.config,
    async () =>
      new Response(JSON.stringify({ data: discoveredIds.map((id) => ({ id })) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  );
  onTestFinished(() => adminService.close());

  // Warm all four caches.
  await adminService.listModels({});
  await adminService.listDynamicModels();
  await adminService.listTemplates();
  await adminService.listDiscoveryCandidates();

  // Admin model mutations
  await adminService.updateModel(f.principal, {
    rawModelId: 'model-alpha',
    displayLabel: 'Alpha Updated',
  });
  expect((await adminService.listModels({ q: 'model-alpha' })).items[0]!.displayLabel).toBe(
    'Alpha Updated',
  );

  await adminService.createModel(f.principal, {
    rawModelId: 'model-manual-beta',
    displayLabel: 'Manual Beta',
    category: 'chat',
  });
  expect((await adminService.listModels({ q: 'model-manual-beta' })).items).toHaveLength(1);

  // Route publish + platform default + dynamic scene update
  await adminService.publishRoutes(f.principal, {
    routes: [
      {
        ...makeChatRouteFixture('model-alpha', 'openai', {
          source: 'cache test',
          sourceVersion: 'v1',
        }),
        capabilityMetadata: { contextWindow: 8192, maxOutputTokens: 1024 },
      },
      {
        ...findFixtureRoute('gpt-image-2', 'image.generate'),
        rawModelId: 'model-alpha',
      },
    ],
  });
  expect(
    (await adminService.listModels({ q: 'model-alpha' })).items[0]!.chatRouteMeta
      ?.declarationVersion,
  ).toBe(2);

  await adminService.updatePlatformDefault(f.principal, {
    usage: 'chat',
    rawModelId: 'model-alpha',
  });
  expect(
    (await adminService.listModels({})).platformDefaults.find((d) => d.usage === 'chat')
      ?.rawModelId,
  ).toBe('model-alpha');

  await adminService.updateDynamicModel(f.principal, 'image.smart_upscale', {
    expectedRevision: 0,
    enabled: true,
    primaryModelId: 'model-alpha',
    fallbackModelIds: [],
  });
  expect(
    (await adminService.listDynamicModels()).items.find(
      (scene) => scene.sceneKey === 'image.smart_upscale',
    ),
  ).toMatchObject({ enabled: true, primaryModelId: 'model-alpha' });
  expect(
    (await adminService.listModels({ q: 'model-alpha' })).items[0]!.sceneBindings,
  ).toMatchObject([{ sceneKey: 'image.smart_upscale', enabled: true, role: 'primary' }]);

  // Template mutations
  const { rawModelId: _, ...routeTemplate } = makeChatRouteFixture('ignored', 'openai', {
    source: 'cache test',
    sourceVersion: 'v1',
  });
  void _;
  const createdTpl = (
    await adminService.createTemplate(f.principal, {
      templateKey: 'cache-test-tpl',
      label: 'Cache Test Template',
      description: 'Test template cache invalidation',
      sortOrder: 999,
      routeTemplate,
    })
  ).template;
  expect((await adminService.listTemplates()).items.some((t) => t.id === createdTpl.id)).toBe(true);
  await adminService.updateTemplate(f.principal, {
    id: createdTpl.id,
    templateKey: 'cache-test-tpl',
    label: 'Cache Test Template V2',
    description: 'Updated',
    sortOrder: 999,
    routeTemplate: createdTpl.routeTemplate,
  });
  expect(
    (await adminService.listTemplates()).items.find((t) => t.id === createdTpl.id)?.label,
  ).toBe('Cache Test Template V2');
  await adminService.deleteTemplate(f.principal, { id: createdTpl.id });
  expect((await adminService.listTemplates()).items.some((t) => t.id === createdTpl.id)).toBe(
    false,
  );

  // Discovery + ignore/unignore mutations
  await adminService.discoverOneLink(f.principal, { apiKey: 'sk-probe-fixture-key' });
  expect(
    (await adminService.listDiscoveryCandidates()).candidates.find(
      (c) => c.rawModelId === 'probe-fresh-1',
    )?.importState,
  ).toBe('new');

  await adminService.ignoreDiscoveryModels(f.principal, { rawModelIds: ['probe-fresh-1'] });
  expect(
    (await adminService.listDiscoveryCandidates()).candidates.find(
      (c) => c.rawModelId === 'probe-fresh-1',
    )?.importState,
  ).toBe('ignored');

  await adminService.unignoreDiscoveryModels(f.principal, { rawModelIds: ['probe-fresh-1'] });
  expect(
    (await adminService.listDiscoveryCandidates()).candidates.find(
      (c) => c.rawModelId === 'probe-fresh-1',
    )?.importState,
  ).toBe('new');

  // Direct ProviderStore route & verification mutations notify AdminService cache.
  await f.store.importRoutes([
    {
      ...makeChatRouteFixture('model-alpha', 'openai', {
        source: 'cli route import',
        sourceVersion: 'v2',
      }),
      capabilityMetadata: { contextWindow: 16384, maxOutputTokens: 2048 },
    },
  ]);
  expect(
    (await adminService.listModels({ q: 'model-alpha' })).items[0]!.chatRouteMeta
      ?.declarationVersion,
  ).toBe(3);

  const model = f.models.find((m) => m.raw_model_id === 'model-alpha')!;
  const chatSnapshot = await f.service.resolveChat(
    f.actor,
    await f.service.selectChat(f.actor, modelReference(model.model_key)),
  );
  await f.store.recordVerification(f.actor.userId, chatSnapshot, 'cache-test-verified');
  expect(
    (await adminService.listModels({ q: 'model-alpha' })).items[0]!.userVerifiedChatCount,
  ).toBe(1);

  // Clean model deletion invalidation
  await adminService.deleteModel(f.principal, { rawModelId: 'model-manual-beta' });
  expect((await adminService.listModels({ q: 'model-manual-beta' })).items).toHaveLength(0);
});

it('discards stale in-flight read fills when a write invalidates the generation', async () => {
  const f = await providerSqlFixture(['race-model']);
  await f.adminService.updateModel(f.principal, {
    rawModelId: 'race-model',
    displayLabel: 'initial-label',
  });

  const fetchedOld = Promise.withResolvers<void>();
  const releaseSlowRead = Promise.withResolvers<void>();
  const originalRead = f.admin.readUnifiedModelSources.bind(f.admin);
  let calls = 0;
  vi.spyOn(f.admin, 'readUnifiedModelSources').mockImplementation(async () => {
    calls++;
    const result = await originalRead();
    if (calls === 1) {
      fetchedOld.resolve();
      await releaseSlowRead.promise;
    }
    return result;
  });

  const slowRead = f.adminService.listModels({ q: 'race-model' });
  await fetchedOld.promise;

  await f.adminService.updateModel(f.principal, {
    rawModelId: 'race-model',
    displayLabel: 'committed-after-read',
  });
  releaseSlowRead.resolve();

  expect((await slowRead).items[0]!.displayLabel).toBe('committed-after-read');
  expect((await f.adminService.listModels({ q: 'race-model' })).items[0]!.displayLabel).toBe(
    'committed-after-read',
  );
  expect(calls).toBe(2);
});

it('coalesces concurrent home-examples public reads without caching stale snapshots across sequential calls', async () => {
  const f = await libraryFixture();
  f.objects.head = async () => ({ size: 42, etag: 'source' });
  f.objects.copy = async () => ({ etag: 'frozen' });
  const { id: dramaId } = await f.drama();
  await f.pool.query('INSERT INTO mio_drama_script_workspaces(project_id,owner_id) VALUES($1,$2)', [
    dramaId,
    f.ownerId,
  ]);

  const home = createHomeExamples(f);
  onTestFinished(() => home.close());

  expect(await home.cards()).toEqual({ canvas: null, drama: null });
  expect(await home.preview('drama')).toBeNull();

  const { jobId } = await home.management.publish('admin', 'drama', {
    userId: f.ownerId,
    projectId: dramaId,
    expectedRevision: 0,
    title: '缓存示例',
  });
  await expect
    .poll(() => home.management.job(jobId), { timeout: 8000 })
    .toMatchObject({ status: 'succeeded', errorCode: null });

  const querySpy = vi.spyOn(f.pool, 'query');
  const [cardsA, cardsB] = await Promise.all([home.cards(), home.cards()]);
  expect(cardsA.drama).toMatchObject({ slot: 'drama', revision: 1, title: '缓存示例' });
  expect(cardsB).toEqual(cardsA);
  expect(
    querySpy.mock.calls.filter(
      ([sql]) => typeof sql === 'string' && sql.includes('mio_home_examples'),
    ).length,
  ).toBe(1);
  querySpy.mockRestore();

  const connectSpy = vi.spyOn(f.pool, 'connect');
  const [previewA, previewB] = await Promise.all([home.preview('drama'), home.preview('drama')]);
  expect(previewA).toMatchObject({ slot: 'drama', revision: 1, title: '缓存示例' });
  expect(previewB).toEqual(previewA);
  expect(connectSpy).toHaveBeenCalledTimes(1);
  connectSpy.mockRestore();

  // Sequential reads must observe live DB updates immediately without stale TTL retention.
  await f.pool.query("UPDATE mio_home_examples SET title='更新示例' WHERE slot='drama'");
  expect((await home.cards()).drama?.title).toBe('更新示例');
  expect((await home.preview('drama'))?.title).toBe('更新示例');

  await home.management.clear('drama', 1);
  expect(await home.cards()).toEqual({ canvas: null, drama: null });
  expect(await home.preview('drama')).toBeNull();
});
