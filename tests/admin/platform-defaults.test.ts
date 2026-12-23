import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { legacyVideoRouteEntries } from '../../scripts/service/legacy-video-routes.ts';
import { adminSchemaSQL } from '../../src/admin/schema.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { makeAudioRouteFixture } from '../providers/fixtures/onelink-audio-route.ts';
import { findFixtureRoute } from '../providers/fixtures/onelink-routes-fixture.ts';
import { providerSqlFixture } from '../providers/fixtures/provider-sql-fixture.ts';

const inUse = { status: 409, code: 'PLATFORM_DEFAULT_IN_USE' };
const cli = { actorType: 'cli', actorName: 'fixture' } as const;
const openai1KSeedKey = 'openai_1k_exact_16_9_v1';
const oldOpenai1KPixels = { '16:9': '1408x800', '9:16': '800x1408' };

it.each(['openai-chat', 'anthropic-messages'])(
  'clears only old system seed budgets and records the migration once for %s',
  async (systemKey) => {
    const id = 'chat-budget-migration';
    const f = await providerSqlFixture([id]);
    const key = 'chat_template_clear_default_max_output_v1';
    await f.store.importRoutes([
      { ...f.route(id), capabilityMetadata: { contextWindow: 16384, maxOutputTokens: 4096 } },
    ]);
    await f.pool.query(
      `UPDATE mio_admin_route_templates SET
        route_template=jsonb_set(route_template,'{capabilityMetadata,maxOutputTokens}','4096'),
        updated_by=CASE WHEN template_key=$1 THEN 'system-seed' ELSE 'fixture-admin' END
        WHERE template_key IN ('openai-chat','anthropic-messages')`,
      [systemKey],
    );
    await f.pool.query(
      `INSERT INTO mio_admin_route_templates(id,template_key,label,operation,vendor,driver,route_template,updated_by)
        SELECT gen_random_uuid(),'custom-chat',label,operation,vendor,driver,route_template,'system-seed'
        FROM mio_admin_route_templates WHERE template_key=$1`,
      [systemKey],
    );
    await f.pool.query('DELETE FROM mio_admin_seed_history WHERE seed_key=$1', [key]);
    const templates = async () =>
      (
        await f.pool
          .query(`SELECT template_key AS key, route_template AS route, updated_by AS actor,
        updated_at AS updated FROM mio_admin_route_templates
        WHERE operation='chat' ORDER BY template_key`)
      ).rows;
    const route = async () =>
      (await f.pool.query('SELECT * FROM mio_provider_model_routes WHERE raw_model_id=$1', [id]))
        .rows;
    const before = await templates();
    const beforeRoute = await route();
    await f.pool.query(adminSchemaSQL);
    const migrated = await templates();
    for (const [index, entry] of migrated.entries()) {
      if (entry.key === systemKey) {
        const { maxOutputTokens, ...metadata } = before[index]!.route.capabilityMetadata;
        expect(maxOutputTokens).toBe(4096);
        expect(entry.route).toEqual({ ...before[index]!.route, capabilityMetadata: metadata });
      } else expect(entry).toEqual(before[index]);
    }
    await f.pool.query(adminSchemaSQL);
    expect(await templates()).toEqual(migrated);
    expect(await route()).toEqual(beforeRoute);
    expect(
      (await f.pool.query('SELECT seed_key FROM mio_admin_seed_history WHERE seed_key=$1', [key]))
        .rows,
    ).toEqual([{ seed_key: key }]);
  },
);

it.each(['before-v1', 'existing-pro-after-v1', 'deleted-pro-after-v1'] as const)(
  'upgrades only system image seed templates and preserves admin changes in %s',
  async (scenario) => {
    const f = await providerSqlFixture(['image-matrix-migration']);
    const key = 'route_templates_image_resolution_matrix_v2';
    const legacyKey = 'route_templates_image_resolution_matrix_v1';
    const legacyOpenai = {
      operation: 'image.generate',
      vendor: 'openai',
      driver: 'openai-images',
      submitPath: '/v1/images/generations',
      paramSpec: { allowedSizes: ['1024x1024'], allowedAspectRatios: [] },
    };
    const customSeedream = {
      operation: 'image.generate',
      vendor: 'volcengine',
      driver: 'volcengine-ark-images',
      submitPath: '/volc/api/v3/images/generations',
      paramSpec: { allowedSizes: ['2K'], allowedAspectRatios: [] },
    };

    await f.pool.query(
      `UPDATE mio_admin_route_templates
       SET label = '旧 OpenAI 模板', route_template = $1::jsonb, updated_by = 'system-seed'
     WHERE template_key = 'openai-images'`,
      [JSON.stringify(legacyOpenai)],
    );
    await f.pool.query(
      `UPDATE mio_admin_route_templates
       SET label = '管理员自定义 Seedream', route_template = $1::jsonb, updated_by = 'fixture-admin'
     WHERE template_key = 'seedream-5'`,
      [JSON.stringify(customSeedream)],
    );
    await f.pool.query(`DELETE FROM mio_admin_route_templates WHERE template_key = 'kling-omni'`);
    await f.pool.query('DELETE FROM mio_admin_seed_history WHERE seed_key IN ($1, $2)', [
      key,
      legacyKey,
    ]);
    if (scenario !== 'before-v1')
      await f.pool.query('INSERT INTO mio_admin_seed_history(seed_key) VALUES ($1)', [legacyKey]);
    const proBefore = (
      await f.pool.query<{ id: string }>(
        `UPDATE mio_admin_route_templates
       SET route_template=jsonb_set(route_template, '{paramSpec,allowedOutputFormats}', '["jpeg","png"]')
       WHERE template_key='seedream-5-pro' RETURNING id`,
      )
    ).rows[0];
    if (scenario !== 'existing-pro-after-v1')
      await f.pool.query(
        "DELETE FROM mio_admin_route_templates WHERE template_key='seedream-5-pro'",
      );

    const route = findFixtureRoute('gpt-image-2', 'image.generate');
    await f.store.importRoutes([route]);
    const publishedRoutes = async () =>
      (await f.pool.query('SELECT * FROM mio_provider_model_routes ORDER BY raw_model_id')).rows;
    const previousRoutes = await publishedRoutes();
    await f.pool.query(adminSchemaSQL);
    expect(await publishedRoutes()).toEqual(previousRoutes);

    const loadImageTemplates = async () =>
      new Map(
        (
          await f.pool.query<{
            id: string;
            template_key: string;
            label: string;
            updated_by: string;
            route_template: Record<string, unknown>;
          }>(
            `SELECT id, template_key, label, updated_by, route_template
             FROM mio_admin_route_templates
            WHERE operation = 'image.generate'`,
          )
        ).rows.map((row) => [row.template_key, row]),
      );

    const afterFirst = await loadImageTemplates();
    const upgradedOpenai = afterFirst.get('openai-images');
    expect(upgradedOpenai?.updated_by).toBe('system-seed');
    expect(
      (upgradedOpenai?.route_template.paramSpec as { resolutionSizeMap?: Record<string, unknown> })
        .resolutionSizeMap,
    ).toHaveProperty('4K');
    expect(
      (upgradedOpenai?.route_template.paramSpec as { allowedSizes?: string[] }).allowedSizes,
    ).toEqual(['1K', '2K', '3K', '4K']);

    const preservedSeedream = afterFirst.get('seedream-5');
    expect(preservedSeedream?.label).toBe('管理员自定义 Seedream');
    expect(preservedSeedream?.updated_by).toBe('fixture-admin');
    expect(preservedSeedream?.route_template).toEqual(customSeedream);

    const pro = afterFirst.get('seedream-5-pro');
    if (scenario === 'deleted-pro-after-v1') {
      expect(pro).toBeUndefined();
    } else {
      expect(pro).toMatchObject({
        updated_by: 'system-seed',
        route_template: {
          paramSpec: { allowedSizes: ['1K', '1.5K', '2K'], allowedOutputFormats: [] },
        },
      });
      if (scenario === 'existing-pro-after-v1') expect(pro?.id).toBe(proBefore?.id);
    }
    expect(afterFirst.has('kling-omni')).toBe(false);

    // Deleting seedream-5-pro after migration and re-running schema SQL must NOT resurrect it
    await f.pool.query(
      `DELETE FROM mio_admin_route_templates WHERE template_key = 'seedream-5-pro'`,
    );
    await f.pool.query(adminSchemaSQL);
    const afterSecond = await loadImageTemplates();
    expect(afterSecond.has('seedream-5-pro')).toBe(false);
    expect(
      (await f.pool.query('SELECT seed_key FROM mio_admin_seed_history WHERE seed_key = $1', [key]))
        .rows,
    ).toEqual([{ seed_key: key }]);
  },
);

it('seeds exact OpenAI 1K wide and tall pixels and upgrades only the legacy template cells once', async () => {
  const route = findFixtureRoute('gpt-image-2', 'image.generate');
  const f = await providerSqlFixture([route.rawModelId]);
  const template = async () =>
    (
      await f.pool.query(
        "SELECT * FROM mio_admin_route_templates WHERE template_key='openai-images'",
      )
    ).rows[0]!;
  const published = async () =>
    (
      await f.pool.query(
        "SELECT * FROM mio_provider_model_routes WHERE raw_model_id=$1 AND operation='image.generate'",
        [route.rawModelId],
      )
    ).rows[0]!;

  const fresh = await template();
  expect(fresh.updated_by).toBe('system-seed');
  expect(fresh.route_template.paramSpec.resolutionSizeMap['1K']).toMatchObject({
    '16:9': '1280x720',
    '9:16': '720x1280',
  });
  const expectedRoute = structuredClone(fresh.route_template);
  expectedRoute.paramSpec.resolutionSizeMap['1K']['1:1'] = '1152x1152';
  const legacyRoute = structuredClone(expectedRoute);
  Object.assign(legacyRoute.paramSpec.resolutionSizeMap['1K'], oldOpenai1KPixels);
  const before = (
    await f.pool.query(
      `UPDATE mio_admin_route_templates SET route_template=$1::jsonb, label='旧 OpenAI 展示名称'
        WHERE template_key='openai-images' RETURNING *`,
      [legacyRoute],
    )
  ).rows[0]!;
  await f.store.importRoutes([
    {
      ...route,
      paramSpec: {
        ...route.paramSpec,
        allowedSizes: ['1K'],
        allowedAspectRatios: ['16:9', '9:16'],
        resolutionSizeMap: { '1K': oldOpenai1KPixels },
      },
    },
  ]);
  const publishedBefore = await published();
  expect(publishedBefore.param_spec.resolutionSizeMap['1K']).toEqual(oldOpenai1KPixels);
  await f.pool.query('DELETE FROM mio_admin_seed_history WHERE seed_key=$1', [openai1KSeedKey]);

  await f.pool.query(adminSchemaSQL);
  const migrated = await template();
  expect(migrated).toEqual({
    ...before,
    route_template: expectedRoute,
    updated_at: expect.any(Date),
  });
  expect(await published()).toEqual(publishedBefore);
  const migration = async () =>
    (
      await f.pool.query('SELECT * FROM mio_admin_seed_history WHERE seed_key=$1', [
        openai1KSeedKey,
      ])
    ).rows;
  const applied = await migration();
  expect(applied).toEqual([{ seed_key: openai1KSeedKey, applied_at: expect.any(Date) }]);

  await f.pool.query(adminSchemaSQL);
  expect(await template()).toEqual(migrated);
  expect(await published()).toEqual(publishedBefore);
  expect(await migration()).toEqual(applied);
});

it.each([
  {
    scenario: 'administrator-edited',
    actor: 'fixture-admin',
    pixels: oldOpenai1KPixels,
  },
  {
    scenario: 'old 16:9 cell only',
    actor: 'system-seed',
    pixels: { ...oldOpenai1KPixels, '9:16': '720x1280' },
  },
  {
    scenario: 'old 9:16 cell only',
    actor: 'system-seed',
    pixels: { ...oldOpenai1KPixels, '16:9': '1280x720' },
  },
])('preserves the OpenAI template in the $scenario case', async ({ actor, pixels }) => {
  const f = await providerSqlFixture([]);
  const select = "SELECT * FROM mio_admin_route_templates WHERE template_key='openai-images'";
  const { route_template: route } = (await f.pool.query(select)).rows[0]!;
  Object.assign(route.paramSpec.resolutionSizeMap['1K'], pixels);
  const saved = (
    await f.pool.query(
      `UPDATE mio_admin_route_templates SET route_template=$1::jsonb, updated_by=$2
        WHERE template_key='openai-images' RETURNING *`,
      [route, actor],
    )
  ).rows;
  await f.pool.query('DELETE FROM mio_admin_seed_history WHERE seed_key=$1', [openai1KSeedKey]);

  await f.pool.query(adminSchemaSQL);
  expect((await f.pool.query(select)).rows).toEqual(saved);
});

it.each(['system-seed', 'fixture-admin', 'deleted'])(
  'upgrades only the default Kling Omni template once and preserves published routes (%s)',
  async (owner) => {
    const key = 'kling_omni_multi_reference_v1';
    const route = findFixtureRoute('image-kling-v3-omni', 'image.generate');
    const f = await providerSqlFixture([route.rawModelId]);
    await f.store.importRoutes([route]);
    const published = async () =>
      (
        await f.pool.query(
          "SELECT * FROM mio_provider_model_routes WHERE raw_model_id=$1 AND operation='image.generate'",
          [route.rawModelId],
        )
      ).rows[0]!;
    const original = await published();
    expect(original.param_spec.maxReferenceImages).toBe(1);
    const template = async () =>
      (
        await f.pool.query(
          "SELECT * FROM mio_admin_route_templates WHERE template_key='kling-omni'",
        )
      ).rows[0];
    const fresh = await template();
    expect(fresh.route_template.paramSpec.maxReferenceImages).toBe(10);
    if (owner === 'deleted') {
      await f.pool.query("DELETE FROM mio_admin_route_templates WHERE template_key='kling-omni'");
    } else {
      await f.pool.query(
        `UPDATE mio_admin_route_templates
          SET updated_by=$1,description='旧说明',sort_order=73,
              route_template=jsonb_set(route_template,'{paramSpec,maxReferenceImages}','1')
          WHERE template_key='kling-omni'`,
        [owner],
      );
    }
    const before = await template();
    await f.pool.query('DELETE FROM mio_admin_seed_history WHERE seed_key=$1', [key]);
    await f.pool.query(adminSchemaSQL);
    const migrated = await template();
    expect(migrated).toEqual(
      owner === 'system-seed'
        ? {
            ...before,
            route_template: fresh.route_template,
            description: fresh.description,
            updated_at: expect.any(Date),
          }
        : before,
    );
    const migration = async () =>
      (await f.pool.query('SELECT * FROM mio_admin_seed_history WHERE seed_key=$1', [key])).rows;
    const applied = await migration();
    expect(applied).toEqual([{ seed_key: key, applied_at: expect.any(Date) }]);
    await f.pool.query(adminSchemaSQL);
    expect(await template()).toEqual(migrated);
    expect(await migration()).toEqual(applied);
    expect(await published()).toEqual(original);
  },
);

it.each([
  ['system-seed', 15, 4],
  ['fixture-admin', 15, 15],
  ['system-seed', 3, 3],
] as const)(
  'migrates only the old Ark default once for %s maxN=%i',
  async (owner, previous, expected) => {
    const seed = 'volcengine_ark_independent_draw_max_n_v1';
    const ark = findFixtureRoute('doubao-seedream-5.0-lite', 'image.generate');
    const f = await providerSqlFixture([ark.rawModelId]);
    const templates = async () =>
      (
        await f.pool.query(
          `SELECT template_key, route_template#>'{paramSpec,maxN}' AS count
       FROM mio_admin_route_templates WHERE template_key IN ('seedream-5','seedream-5-pro')
       ORDER BY template_key`,
        )
      ).rows;
    expect(await templates()).toEqual([
      { template_key: 'seedream-5', count: 4 },
      { template_key: 'seedream-5-pro', count: 1 },
    ]);
    await f.pool.query(
      `UPDATE mio_admin_route_templates
     SET updated_by=$1, route_template=jsonb_set(route_template,'{paramSpec,maxN}',to_jsonb($2::int))
     WHERE template_key='seedream-5'`,
      [owner, previous],
    );
    const openai = findFixtureRoute('gpt-image-2', 'image.generate');
    await f.store.importRoutes([
      { ...ark, paramSpec: { ...ark.paramSpec, maxN: 15 } },
      { ...ark, rawModelId: 'ark-no-metadata-limit', paramSpec: { ...ark.paramSpec, maxN: 15 } },
      { ...ark, rawModelId: 'ark-custom-limit', paramSpec: { ...ark.paramSpec, maxN: 3 } },
      { ...openai, paramSpec: { ...openai.paramSpec, maxN: 15 } },
    ]);
    await f.pool.query(
      `UPDATE mio_provider_model_routes SET capability_metadata=jsonb_set(capability_metadata,'{image,maxN}','15')
      WHERE raw_model_id=$1`,
      [ark.rawModelId],
    );
    const routes = async () =>
      (
        await f.pool.query(
          `SELECT raw_model_id, param_spec->'maxN' AS count, capability_metadata#>'{image,maxN}' AS metadata
       FROM mio_provider_model_routes WHERE operation='image.generate' ORDER BY raw_model_id`,
        )
      ).rows;
    await f.pool.query('DELETE FROM mio_admin_seed_history WHERE seed_key=$1', [seed]);
    await f.pool.query(adminSchemaSQL);
    expect(await templates()).toEqual([
      { template_key: 'seedream-5', count: expected },
      { template_key: 'seedream-5-pro', count: 1 },
    ]);
    expect(await routes()).toEqual([
      { raw_model_id: 'ark-custom-limit', count: 3, metadata: null },
      { raw_model_id: 'ark-no-metadata-limit', count: 4, metadata: null },
      { raw_model_id: ark.rawModelId, count: 4, metadata: 4 },
      { raw_model_id: openai.rawModelId, count: 15, metadata: null },
    ]);
    expect(
      (await f.pool.query('SELECT 1 FROM mio_admin_seed_history WHERE seed_key=$1', [seed]))
        .rowCount,
    ).toBe(1);

    await f.pool.query(
      `UPDATE mio_admin_route_templates SET route_template=jsonb_set(route_template,'{paramSpec,maxN}','15')
       WHERE template_key='seedream-5';
     UPDATE mio_provider_model_routes SET param_spec=jsonb_set(param_spec,'{maxN}','15')
       WHERE driver='volcengine-ark-images'`,
    );
    const saved = await routes();
    await f.pool.query(adminSchemaSQL);
    expect((await templates())[0].count).toBe(15);
    expect(await routes()).toEqual(saved);
  },
);

it('strips legacy Volcengine/OpenAI protocol defaults from system-seed templates once without touching custom templates or published routes', async () => {
  const seedKey = 'route_templates_image_protocol_cleanup_v1';
  const f = await providerSqlFixture(['doubao-seedream-5-5-261028']);
  const loadTemplates = async () =>
    new Map(
      (
        await f.pool.query<{
          template_key: string;
          updated_by: string;
          route_template: { requestDefaults: Record<string, unknown> };
        }>(
          `SELECT template_key, updated_by, route_template
             FROM mio_admin_route_templates
            WHERE template_key IN ('seedream-5', 'seedream-5-pro', 'openai-images')`,
        )
      ).rows.map((row) => [row.template_key, row]),
    );

  // Fresh seed must omit the deprecated protocol keys.
  const fresh = await loadTemplates();
  expect(fresh.get('seedream-5')?.route_template.requestDefaults).toEqual({
    defaultSize: '2K',
    watermark: false,
  });
  expect(fresh.get('seedream-5-pro')?.route_template.requestDefaults).toEqual({
    defaultSize: '2K',
    watermark: false,
  });
  expect(fresh.get('openai-images')?.route_template.requestDefaults).toEqual({
    defaultSize: '2K',
  });

  // Simulate legacy pre-cleanup rows: two system-seed templates + one admin-customized template.
  await f.pool.query(
    `UPDATE mio_admin_route_templates
        SET route_template = jsonb_set(
          route_template,
          '{requestDefaults}',
          '{"defaultSize":"2K","responseFormat":"b64_json","sequentialImageGeneration":"disabled","stream":false,"watermark":false}'::jsonb
        )
      WHERE template_key = 'seedream-5-pro'`,
  );
  await f.pool.query(
    `UPDATE mio_admin_route_templates
        SET route_template = jsonb_set(
          route_template,
          '{requestDefaults}',
          '{"defaultSize":"2K","responseFormat":"b64_json"}'::jsonb
        )
      WHERE template_key = 'openai-images'`,
  );
  await f.pool.query(
    `UPDATE mio_admin_route_templates
        SET updated_by = 'fixture-admin',
            route_template = jsonb_set(
              route_template,
              '{requestDefaults}',
              '{"defaultSize":"2K","responseFormat":"url","sequentialImageGeneration":"disabled","stream":false,"watermark":false}'::jsonb
            )
      WHERE template_key = 'seedream-5'`,
  );
  await f.pool.query('DELETE FROM mio_admin_seed_history WHERE seed_key = $1', [seedKey]);

  await f.pool.query(adminSchemaSQL);
  const after = await loadTemplates();
  expect(after.get('seedream-5-pro')?.route_template.requestDefaults).toEqual({
    defaultSize: '2K',
    watermark: false,
  });
  expect(after.get('openai-images')?.route_template.requestDefaults).toEqual({
    defaultSize: '2K',
  });
  // Admin-edited template must be preserved untouched.
  expect(after.get('seedream-5')?.route_template.requestDefaults).toEqual({
    defaultSize: '2K',
    responseFormat: 'url',
    sequentialImageGeneration: 'disabled',
    stream: false,
    watermark: false,
  });

  // Re-running adminSchemaSQL is a no-op once seed_key is recorded.
  await f.pool.query(
    `UPDATE mio_admin_route_templates
        SET route_template = jsonb_set(route_template, '{requestDefaults,responseFormat}', '"url"'::jsonb)
      WHERE template_key = 'seedream-5-pro'`,
  );
  await f.pool.query(adminSchemaSQL);
  expect((await loadTemplates()).get('seedream-5-pro')?.route_template.requestDefaults).toEqual({
    defaultSize: '2K',
    watermark: false,
    responseFormat: 'url',
  });
});

it('keeps the ordinary chat budget for a personal default and requires an explicit platform budget', async () => {
  const id = 'explicit-chat-budget';
  const f = await providerSqlFixture([id]);
  const ordinary = { ...f.route(id), capabilityMetadata: { contextWindow: 16384 } };
  const selectDefault = () =>
    f.adminService.updatePlatformDefault(f.principal, { usage: 'chat', rawModelId: id });
  await f.store.importRoutes([ordinary]);
  const selection = await f.service.selectChat(f.actor, 'onelink:chat:' + id);
  expect(await f.service.resolveChat(f.actor, selection)).toMatchObject({ maxOutputTokens: 1024 });
  await expect(selectDefault()).rejects.toMatchObject({
    status: 409,
    code: 'MODEL_MAX_OUTPUT_TOKENS_REQUIRED',
  });
  await f.pool.query(
    "INSERT INTO mio_provider_platform_defaults(usage,raw_model_id) VALUES('chat',$1)",
    [id],
  );
  expect((await f.service.catalog(f.actor, 'chat')).defaults[0]).toMatchObject({
    source: 'platform',
    effective: false,
    unavailableReason: 'MODEL_MAX_OUTPUT_TOKENS_REQUIRED',
  });
  const personal = await f.service.preference(f.actor, 1, selection.modelRef, {
    usage: 'chat',
    isDefault: true,
  });
  expect((await f.service.catalog(f.actor, 'chat')).defaults[0]).toMatchObject({
    source: 'user',
    effective: true,
    unavailableReason: null,
    personalFallback: null,
  });
  expect(await f.service.selectChat(f.actor)).toEqual(selection);
  await f.service.preference(f.actor, personal.revision, null, { usage: 'chat', isDefault: false });
  const explicit = {
    ...ordinary,
    capabilityMetadata: { ...ordinary.capabilityMetadata, maxOutputTokens: 4096 },
  };
  await f.store.importRoutes([explicit]);
  await selectDefault();
  await expect(f.store.importRoutes([ordinary])).rejects.toMatchObject(inUse);
  expect(await f.service.resolveChat(f.actor, selection)).toMatchObject({ maxOutputTokens: 4096 });
});

it('distinguishes unavailable frozen chat routes without refreshing their selection', async () => {
  const id = 'frozen-exact-route-guard';
  const f = await providerSqlFixture([id]);
  const visible = (flag: boolean) =>
    f.pool.query('UPDATE mio_provider_catalog_models SET user_visible=$2 WHERE raw_model_id=$1', [
      id,
      flag,
    ]);
  const image = { ...findFixtureRoute('gpt-image-2', 'image.generate'), rawModelId: id };
  await f.store.importRoutes([image]);
  const selected = await f.service.selectChat(f.actor, 'onelink:chat:' + id);
  const check = (binding = selected, actor = f.actor) =>
    f.service.assertChatRouteAvailable(actor, binding);
  const modelKey = f.models[0]!.model_key;
  const historical = { ...selected, modelKey, modelRef: 'onelink:model:' + modelKey };
  const missing = { status: 409, code: 'MODEL_NOT_FOUND' };
  await check();
  await check(historical);
  await expect(check({ ...historical, modelId: id.toUpperCase() })).rejects.toMatchObject(missing);
  await expect(check({ ...historical, modelKey: randomUUID() })).rejects.toMatchObject(missing);
  await expect(check({ ...historical, providerConfigId: randomUUID() })).rejects.toMatchObject(
    missing,
  );
  await expect(check(historical, { ...f.actor, userId: randomUUID() })).rejects.toMatchObject(
    missing,
  );
  await visible(false);
  await expect(check(historical)).rejects.toMatchObject({ status: 409, code: 'MODEL_HIDDEN' });
  await expect(check()).rejects.toMatchObject({ status: 409, code: 'MODEL_HIDDEN' });
  await visible(true);
  await f.store.importRoutes([{ ...f.route(id), enabled: false }]);
  await expect(check()).rejects.toMatchObject({ status: 409, code: 'MODEL_ROUTE_DISABLED' });
  await f.store.deleteRoutes(id, cli, 'chat');
  await expect(check()).rejects.toMatchObject({ status: 409, code: 'ADAPTER_PENDING' });
  await f.store.importRoutes([f.route(id)]);
  await f.pool.query(
    'UPDATE mio_provider_model_routes SET capability_metadata=\'{"inputModalities":["audio"]}\' WHERE raw_model_id=$1 AND operation=\'chat\'',
    [id],
  );
  await expect(check()).rejects.toMatchObject({ status: 409, code: 'ADAPTER_PENDING' });
  await f.store.importRoutes([f.route(id)]);
  await f.pool.query(
    'UPDATE mio_provider_catalog_models SET model_key=gen_random_uuid() WHERE raw_model_id=$1',
    [id],
  );
  await expect(check()).rejects.toMatchObject(missing);
  await check(historical);
  await f.pool.query('DELETE FROM mio_provider_models WHERE provider_id=$1 AND model_key=$2', [
    f.providerId,
    modelKey,
  ]);
  await expect(check(historical)).rejects.toMatchObject(missing);
});

it('protects only the referenced operations and rolls back rejected publish, rollback and delete mutations', async () => {
  const id = 'video-kling-v3';
  const f = await providerSqlFixture([id]);
  const chat = {
    ...f.route(id),
    capabilityMetadata: { contextWindow: 16384, maxOutputTokens: 2048 },
  };
  const image = { ...findFixtureRoute('gpt-image-2', 'image.generate'), rawModelId: id };
  const video = legacyVideoRouteEntries([id])[0]!;
  const initial = await f.adminService.listRevisions(id, undefined);
  const oldChatRevision = initial.routeRevisions[0]!.id;
  await f.store.importRoutes([chat, image, video]);
  for (const usage of ['chat', 'image', 'video']) {
    const result = await f.adminService.updatePlatformDefault(f.principal, {
      usage,
      rawModelId: id,
    });
    expect(result.platformDefaults.find((item) => item.usage === usage)).toMatchObject({
      rawModelId: id,
      updatedBy: f.account.username,
    });
  }
  const catalog = await f.adminService.listModels({});
  expect(catalog.items).toMatchObject([
    { rawModelId: id, imageRouteMeta: { enabled: true, runtimeAvailable: true } },
  ]);
  const modelRef = catalog.platformDefaults[0]!.modelRef;
  expect(modelRef).toMatch(/^onelink:model:/);
  expect(catalog.platformDefaults.map((item) => item.modelRef)).toEqual([
    modelRef,
    modelRef,
    modelRef,
    null,
    null,
  ]);
  // A runnable update to a referenced route still succeeds.
  await expect(
    f.store.importRoutes([{ ...chat, sourceVersion: 'new-source' }]),
  ).resolves.toMatchObject({ updated: 1 });

  const before = await f.adminService.listRevisions(id, undefined);
  await expect(
    f.adminService.publishRoutes(f.principal, {
      routes: [{ ...chat, enabled: false }, f.route('new-catalog-in-rejected-batch')],
    }),
  ).rejects.toMatchObject(inUse);
  await expect(
    f.adminService.rollbackRoute(f.principal, { revisionId: oldChatRevision }),
  ).rejects.toMatchObject(inUse);
  await expect(f.store.importRoutes([{ ...image, enabled: false }])).rejects.toMatchObject(inUse);
  await expect(f.store.importRoutes([{ ...video, enabled: false }])).rejects.toMatchObject(inUse);
  await expect(
    f.adminService.updateModel(f.principal, { rawModelId: id, userVisible: false }),
  ).rejects.toMatchObject(inUse);
  await expect(
    f.adminService.deleteModel(f.principal, { rawModelId: id, ignoreFutureImports: true }),
  ).rejects.toMatchObject(inUse);
  await expect(
    f.adminService.deleteRoute(f.principal, { rawModelId: id, operation: 'video.generate' }),
  ).rejects.toMatchObject(inUse);
  await expect(f.store.deleteRoutes(id, cli)).rejects.toMatchObject(inUse);
  expect(await f.adminService.listRevisions(id, undefined)).toEqual(before);
  expect(await f.adminService.listModels({ q: 'new-catalog-in-rejected-batch' })).toMatchObject({
    items: [],
  });
  expect(await f.count('SELECT count(*)::int AS n FROM mio_admin_ignored_models')).toBe(0);

  await f.adminService.updatePlatformDefault(f.principal, { usage: 'image', rawModelId: null });
  await expect(
    f.adminService.deleteRoute(f.principal, { rawModelId: id, operation: 'image.generate' }),
  ).resolves.toMatchObject({ deleted: { operation: 'image.generate' } });
  const afterDelete = await f.adminService.listModels({});
  expect(afterDelete.items).toMatchObject([
    { rawModelId: id, imageRoute: null, imageRouteMeta: null },
  ]);
  expect(afterDelete.platformDefaults.map((item) => item.rawModelId)).toEqual([
    id,
    null,
    id,
    null,
    null,
  ]);
  await expect(
    f.adminService.updatePlatformDefault(f.principal, { usage: 'image', rawModelId: id }),
  ).rejects.toMatchObject({ status: 409, code: 'ADAPTER_PENDING' });
  await expect(f.store.deleteRoutes(id, cli, 'chat')).rejects.toMatchObject(inUse);
});

it('keeps platform writes and audits atomic and clears idempotently', async () => {
  const id = 'audit-target';
  const successor = 'audit-successor';
  const f = await providerSqlFixture([id, successor]);
  await f.store.importRoutes(
    [id, successor].map((rawModelId) => ({
      ...f.route(rawModelId),
      capabilityMetadata: { contextWindow: 16384, maxOutputTokens: 2048 },
    })),
  );
  const change = (rawModelId: string | null) =>
    f.adminService.updatePlatformDefault(f.principal, { usage: 'chat', rawModelId });
  const read = async () => (await f.adminService.listModels({})).platformDefaults[0]!;
  await f.pool.query(`ALTER TABLE mio_admin_audit_logs ADD CONSTRAINT reject_default_audit
    CHECK (action NOT IN ('model.default.update','model.default.clear')) NOT VALID`);
  await expect(change(id)).rejects.toMatchObject({ code: 'ADMIN_UNAVAILABLE' });
  expect((await read()).rawModelId).toBeNull();
  await f.pool.query('ALTER TABLE mio_admin_audit_logs DROP CONSTRAINT reject_default_audit');
  await change(id);
  await change(successor);
  await f.pool.query(`ALTER TABLE mio_admin_audit_logs ADD CONSTRAINT reject_default_clear
    CHECK (action <> 'model.default.clear') NOT VALID`);
  await expect(change(null)).rejects.toMatchObject({ code: 'ADMIN_UNAVAILABLE' });
  expect((await read()).rawModelId).toBe(successor);
  await f.pool.query('ALTER TABLE mio_admin_audit_logs DROP CONSTRAINT reject_default_clear');
  await change(null);
  expect(await change(null)).toEqual({
    platformDefaults: (await f.adminService.listModels({})).platformDefaults,
  });
  expect((await read()).rawModelId).toBeNull();
  const audit = await f.pool.query(
    "SELECT action,target_id,before_state,after_state FROM mio_admin_audit_logs WHERE action LIKE 'model.default.%' ORDER BY created_at",
  );
  expect(audit.rows).toEqual([
    {
      action: 'model.default.update',
      target_id: 'chat',
      before_state: null,
      after_state: { usage: 'chat', rawModelId: id },
    },
    {
      action: 'model.default.update',
      target_id: 'chat',
      before_state: { usage: 'chat', rawModelId: id },
      after_state: { usage: 'chat', rawModelId: successor },
    },
    {
      action: 'model.default.clear',
      target_id: 'chat',
      before_state: { usage: 'chat', rawModelId: successor },
      after_state: { usage: 'chat', rawModelId: null },
    },
    {
      action: 'model.default.clear',
      target_id: 'chat',
      before_state: null,
      after_state: { usage: 'chat', rawModelId: null },
    },
  ]);
});

it('audits the row replaced by each concurrent setter of the same usage', async () => {
  const firstId = 'audit-first';
  const secondId = 'audit-second';
  const ids = [firstId, secondId];
  const f = await providerSqlFixture(ids);
  await f.store.importRoutes(
    ids.map((id) => ({
      ...f.route(id),
      capabilityMetadata: { contextWindow: 16384, maxOutputTokens: 2048 },
    })),
  );
  const written = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const holder = f.peer(async (sql) => {
    if (sql.startsWith('INSERT INTO mio_provider_platform_defaults')) {
      written.resolve();
      await release.promise;
    }
  });
  const follower = f.peer();
  const first = holder.adminService.updatePlatformDefault(f.principal, {
    usage: 'chat',
    rawModelId: firstId,
  });
  await written.promise;
  const second = follower.adminService.updatePlatformDefault(f.principal, {
    usage: 'chat',
    rawModelId: secondId,
  });
  try {
    await f.waitBlocked(follower.name);
  } finally {
    release.resolve();
    await Promise.all([first, second]);
  }
  expect(
    (
      await f.pool.query(
        "SELECT before_state,after_state FROM mio_admin_audit_logs WHERE action='model.default.update' ORDER BY created_at",
      )
    ).rows,
  ).toEqual([
    { before_state: null, after_state: { usage: 'chat', rawModelId: firstId } },
    {
      before_state: { usage: 'chat', rawModelId: firstId },
      after_state: { usage: 'chat', rawModelId: secondId },
    },
  ]);
});

it.each([
  ['hide', 'MODEL_HIDDEN', 'chat'],
  ['delete', 'MODEL_NOT_FOUND', 'chat'],
  ['disable', 'MODEL_ROUTE_DISABLED', 'chat'],
  ['remove', 'ADAPTER_PENDING', 'chat'],
  ['disable TTS', 'MODEL_ROUTE_DISABLED', 'voice'],
  ['reclassify music', 'MODEL_USAGE_UNSUPPORTED', 'music'],
] as const)(
  'serializes default writes with %s in both lock orders',
  async (mutation, mutationError, usage) => {
    for (const setterFirst of [true, false]) {
      const id = 'rack';
      const f = await providerSqlFixture([id]);
      const chat = {
        ...f.route(id),
        capabilityMetadata: { contextWindow: 16384, maxOutputTokens: 2048 },
      };
      const tts = makeAudioRouteFixture(id);
      await f.store.importRoutes([
        chat,
        { ...findFixtureRoute('gpt-image-2', 'image.generate'), rawModelId: id },
        ...(usage === 'voice' ? [tts] : []),
      ]);
      if (usage === 'music')
        await f.adminService.updateModel(f.principal, { rawModelId: id, category: 'music' });
      const locked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const holder = f.peer(async (sql) => {
        if (
          sql.startsWith('INSERT INTO mio_provider_catalog_models') ||
          (sql.startsWith('SELECT') &&
            sql.includes('FROM mio_provider_catalog_models') &&
            sql.includes('FOR UPDATE'))
        ) {
          locked.resolve();
          await release.promise;
        }
      });
      const follower = f.peer();
      const set = (peer: typeof holder) =>
        peer.adminService.updatePlatformDefault(f.principal, { usage, rawModelId: id });
      const mutate = (peer: typeof holder) => {
        switch (mutation) {
          case 'hide':
            return peer.adminService.updateModel(f.principal, {
              rawModelId: id,
              userVisible: false,
            });
          case 'delete':
            return peer.adminService.deleteModel(f.principal, { rawModelId: id });
          case 'disable':
            return peer.store.importRoutes([{ ...chat, enabled: false }]);
          case 'remove':
            return peer.store.deleteRoutes(id, cli, 'chat');
          case 'disable TTS':
            return peer.store.importRoutes([{ ...tts, enabled: false }]);
          case 'reclassify music':
            return peer.adminService.updateModel(f.principal, {
              rawModelId: id,
              category: null,
            });
        }
      };
      const observed = (request: Promise<unknown>) =>
        request.then(
          () => null,
          (error: unknown) => error,
        );
      const first = observed(setterFirst ? set(holder) : mutate(holder));
      await locked.promise;
      const second = observed(setterFirst ? mutate(follower) : set(follower));
      try {
        await f.waitBlocked(follower.name);
      } finally {
        release.resolve();
      }
      expect(await first).toBeNull();
      expect(await second).toMatchObject({
        code: setterFirst ? 'PLATFORM_DEFAULT_IN_USE' : mutationError,
      });
      const { platformDefaults } = await f.adminService.listModels({});
      expect(platformDefaults.find((item) => item.usage === usage)?.rawModelId).toBe(
        setterFirst ? id : null,
      );
    }
  },
);

it('uses the discovered TTS reference for a voice default and exposes the platform reference before discovery', async () => {
  const voice = 'discovered-voice';
  const listOnly = 'voice-directory-only';
  const f = await providerSqlFixture([voice, listOnly]);
  await f.store.deleteRoutes(voice, cli, 'chat');
  await f.store.deleteRoutes(listOnly, cli, 'chat');
  await f.store.importRoutes([
    makeAudioRouteFixture(voice),
    makeAudioRouteFixture(voice, 'audio.voices.list'),
    makeAudioRouteFixture(listOnly, 'audio.voices.list'),
  ]);
  for (const rawModelId of [voice, listOnly])
    await f.adminService.updateModel(f.principal, { rawModelId, userVisible: true });
  const modelRef =
    'onelink:model:' + f.models.find(({ raw_model_id }) => raw_model_id === voice)!.model_key;
  const listRef =
    'onelink:model:' + f.models.find(({ raw_model_id }) => raw_model_id === listOnly)!.model_key;
  const before = await f.service.listVoiceModels(f.actor);
  expect(before).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        modelRef,
        modelId: voice,
        voice: expect.objectContaining({ generationAvailable: true }),
      }),
      expect.objectContaining({
        modelRef: listRef,
        modelId: listOnly,
        voice: expect.objectContaining({ generationAvailable: false }),
      }),
    ]),
  );
  const { platformDefaults } = await f.adminService.updatePlatformDefault(f.principal, {
    usage: 'voice',
    rawModelId: voice,
  });
  const platformModelRef = platformDefaults.find(({ usage }) => usage === 'voice')!.modelRef;
  expect(platformModelRef).not.toBe(modelRef);
  expect(await f.service.listVoiceModels(f.actor)).toEqual(before);
  expect(await f.service.listAudioModels(f.actor, 'tts')).toMatchObject([
    { modelId: voice, modelRef },
  ]);
  const catalog = await f.service.catalog(f.actor, 'voice');
  expect(catalog.items).toContainEqual(expect.objectContaining({ modelId: voice, modelRef }));
  expect(catalog.defaults.find(({ usage }) => usage === 'voice')).toEqual({
    usage: 'voice',
    modelRef,
    source: 'platform',
    effective: true,
    unavailableReason: null,
    platformModelRef: modelRef,
    personalFallback: null,
  });
  await expect(
    f.service.preference(f.actor, 1, listRef, {
      usage: 'voice',
      isDefault: true,
    }),
  ).rejects.toMatchObject({ status: 409, code: 'ADAPTER_PENDING' });

  const other = { userId: randomUUID(), sessionId: 'no-audio-discovery' };
  const provider = await f.service.save(other, 0, 'synthetic-sql-key');
  expect((await f.service.catalog(other)).defaults.find(({ usage }) => usage === 'voice')).toEqual({
    usage: 'voice',
    modelRef: platformModelRef,
    source: 'platform',
    effective: false,
    unavailableReason: 'MODEL_CATALOG_NOT_DISCOVERED',
    platformModelRef,
    personalFallback: null,
  });
  expect(await f.service.listAudioModels(other, 'tts')).toEqual([]);
  await expect(
    f.service.preference(other, provider.revision, platformModelRef, {
      usage: 'voice',
      isDefault: true,
    }),
  ).rejects.toMatchObject({ status: 409, code: 'MODEL_CATALOG_NOT_DISCOVERED' });

  const expectUnavailableVoice = async (membership: string, unavailableReason: string) => {
    const { defaults, items } = await f.service.catalog(f.actor, 'voice');
    expect(items).toContainEqual(expect.objectContaining({ modelId: voice, modelRef, membership }));
    expect(defaults.find(({ usage }) => usage === 'voice')).toMatchObject({
      modelRef,
      platformModelRef: modelRef,
      source: 'platform',
      effective: false,
      unavailableReason,
      personalFallback: null,
    });
    expect(await f.service.listAudioModels(f.actor, 'tts')).toEqual([]);
  };
  const refreshed = createProviderService(f.store, f.config, async () =>
    Response.json({ data: [{ id: listOnly }] }),
  );
  expect(await refreshed.discover(f.actor)).toMatchObject({ status: 'connected' });
  await expectUnavailableVoice('removed', 'MODEL_REMOVED');
  const current = (await f.service.get(f.actor))!;
  await f.service.save(f.actor, current.revision, 'rotated-synthetic-voice-key');
  await expectUnavailableVoice('historical', 'MODEL_CATALOG_NOT_DISCOVERED');
});

it('cannot delete a default route created after a catalog lock miss', async () => {
  const id = 'new-during-delete';
  const f = await providerSqlFixture([]);
  const readDefaults = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const deleter = f.peer(async (sql) => {
    // The old path continued after a lock miss. Pause after its empty reference check.
    if (sql.startsWith('SELECT usage FROM mio_provider_platform_defaults')) {
      readDefaults.resolve();
      await finish.promise;
    }
  });
  const removal = deleter.store.deleteRoutes(id, cli, 'chat');
  try {
    await Promise.race([readDefaults.promise, removal]);
    await f.store.importRoutes([
      { ...f.route(id), capabilityMetadata: { contextWindow: 16384, maxOutputTokens: 2048 } },
    ]);
    await f.adminService.updatePlatformDefault(f.principal, { usage: 'chat', rawModelId: id });
  } finally {
    finish.resolve();
  }
  expect(await removal).toEqual([]);
  expect(await f.service.selectChat(f.actor)).toMatchObject({ modelId: id });
});

it('falls back from an unavailable historical personal choice without modifying it', async () => {
  const id = 'platform-for-legacy';
  const f = await providerSqlFixture([id]);
  await f.store.importRoutes([
    { ...f.route(id), capabilityMetadata: { contextWindow: 16384, maxOutputTokens: 2048 } },
  ]);
  const result = await f.adminService.updatePlatformDefault(f.principal, {
    usage: 'chat',
    rawModelId: id,
  });
  const ref = result.platformDefaults[0]!.modelRef;
  await f.pool.query(
    `INSERT INTO mio_provider_model_preferences(provider_id,raw_model_id,usage,enabled,is_default,model_ref)
     VALUES($1,'deleted-before-reference-backfill','chat',true,true,NULL)`,
    [f.providerId],
  );
  const read = async () => (await f.service.catalog(f.actor)).defaults[0];
  const storedPreference = async () =>
    (
      await f.pool.query(
        `SELECT p.*,c.revision FROM mio_provider_model_preferences p
       JOIN mio_provider_configs c ON c.id=p.provider_id WHERE p.provider_id=$1`,
        [f.providerId],
      )
    ).rows;
  const before = await storedPreference();
  expect(await read()).toEqual({
    usage: 'chat',
    modelRef: ref,
    source: 'platform',
    effective: true,
    unavailableReason: null,
    platformModelRef: ref,
    personalFallback: { modelRef: null, unavailableReason: 'MODEL_HIDDEN' },
  });
  expect(await f.service.selectChat(f.actor)).toMatchObject({ modelRef: ref, modelId: id });
  expect(await storedPreference()).toEqual(before);

  const stopped = await f.service.preference(f.actor, 1, ref, { usage: 'chat', enabled: false });
  const invalid = {
    usage: 'chat',
    modelRef: null,
    source: 'user',
    effective: false,
    unavailableReason: 'MODEL_HIDDEN',
    platformModelRef: ref,
    personalFallback: null,
  };
  expect(await read()).toEqual(invalid);
  await expect(f.service.selectChat(f.actor)).rejects.toMatchObject({
    status: 409,
    code: 'MODEL_DEFAULT_INVALID',
  });
  const enabled = await f.service.preference(f.actor, stopped.revision, ref, {
    usage: 'chat',
    enabled: true,
  });
  await f.service.settings(f.actor, enabled.revision, { enabled: false });
  expect(await read()).toEqual({ ...invalid, unavailableReason: 'PROVIDER_DISABLED' });
  await f.pool.query(
    "UPDATE mio_provider_configs SET enabled=true,credential_auth_state='rejected' WHERE id=$1",
    [f.providerId],
  );
  expect(await read()).toEqual({ ...invalid, unavailableReason: 'PROVIDER_AUTH_REJECTED' });
  await f.pool.query("UPDATE mio_provider_configs SET credential_auth_state='valid' WHERE id=$1", [
    f.providerId,
  ]);
  await f.adminService.updatePlatformDefault(f.principal, { usage: 'chat', rawModelId: null });
  expect(await read()).toEqual({ ...invalid, platformModelRef: null });
  await expect(f.service.selectChat(f.actor)).rejects.toMatchObject({
    status: 409,
    code: 'MODEL_DEFAULT_INVALID',
  });
});

it.each(['image', 'video'] as const)(
  'falls back to a platform %s target when the personal one is disabled',
  async (usage) => {
    const [personal, platform] = ['defaults-personal-media', 'defaults-platform-media'] as const;
    const f = await providerSqlFixture([personal, platform]);
    const route =
      usage === 'image'
        ? findFixtureRoute('gpt-image-2', 'image.generate')
        : legacyVideoRouteEntries(['video-kling-v3'])[0]!;
    await f.store.importRoutes(
      [personal, platform].map((rawModelId) => ({ ...route, rawModelId })),
    );
    const runtime = createProviderService(f.store, f.config, undefined, true);
    const { platformDefaults } = await f.adminService.updatePlatformDefault(f.principal, {
      usage,
      rawModelId: platform,
    });
    const platformModelRef = platformDefaults.find((entry) => entry.usage === usage)!.modelRef!;
    const catalog = await runtime.catalog(f.actor, usage);
    const modelRef = catalog.items.find(({ modelId }) => modelId === personal)!.modelRef;
    const read = async () =>
      (await runtime.catalog(f.actor, usage)).defaults.find((entry) => entry.usage === usage);
    const chosen = await runtime.preference(f.actor, 1, modelRef, { usage, isDefault: true });
    expect(await read()).toMatchObject({
      modelRef,
      source: 'user',
      effective: true,
      personalFallback: null,
    });
    const disabled = await runtime.preference(f.actor, chosen.revision, modelRef, {
      usage,
      enabled: false,
    });
    expect(await read()).toEqual({
      usage,
      modelRef: platformModelRef,
      source: 'platform',
      effective: true,
      unavailableReason: null,
      platformModelRef,
      personalFallback: { modelRef, unavailableReason: 'MODEL_DISABLED' },
    });
    await runtime.preference(f.actor, disabled.revision, platformModelRef, {
      usage,
      enabled: false,
    });
    expect(await read()).toEqual({
      usage,
      modelRef,
      source: 'user',
      effective: false,
      unavailableReason: 'MODEL_DISABLED',
      platformModelRef,
      personalFallback: null,
    });
  },
);

it('reads account-specific defaults without an admin service or upstream discovery', async () => {
  const id = 'video-kling-v3';
  const f = await providerSqlFixture([id]);
  const chat = {
    ...f.route(id),
    capabilityMetadata: { contextWindow: 32768, maxOutputTokens: 2048 },
  };
  await f.store.importRoutes([chat, legacyVideoRouteEntries([id])[0]!]);
  const runtime = createProviderService(
    f.store,
    { ...f.config, catalogWhitelist: false },
    async () => {
      throw new Error('EXTERNAL_REQUEST_FORBIDDEN');
    },
    true,
  );
  const a = f.actor;
  const b = { userId: randomUUID(), sessionId: 'never-discovered' };
  const read = async (actor: typeof a, usage: 'chat' | 'video') =>
    (await runtime.catalog(actor)).defaults.find((item) => item.usage === usage);
  const notSet = { status: 409, code: 'MODEL_DEFAULT_NOT_SET' };
  const invalid = { status: 409, code: 'MODEL_DEFAULT_INVALID' };
  const notConfigured = { status: 404, code: 'PROVIDER_NOT_CONFIGURED' };
  const disabled = { status: 409, code: 'PROVIDER_DISABLED' };
  const rejected = { status: 409, code: 'PROVIDER_AUTH_REJECTED' };
  const unconfiguredView = { source: null, personalFallback: null, effective: false };
  expect(await read(b, 'chat')).toMatchObject({
    ...unconfiguredView,
    unavailableReason: 'PROVIDER_NOT_CONFIGURED',
  });
  await expect(runtime.selectChat(b)).rejects.toMatchObject(notConfigured);
  await f.pool.query(
    "INSERT INTO mio_provider_platform_defaults(usage,raw_model_id) VALUES ('chat',$1),('video',$1)",
    [id],
  );
  const selection = await runtime.selectChat(a);
  const ref = selection.modelRef;
  expect(await read(b, 'chat')).toEqual({
    usage: 'chat',
    modelRef: ref,
    platformModelRef: ref,
    source: 'platform',
    effective: false,
    unavailableReason: 'PROVIDER_NOT_CONFIGURED',
    personalFallback: null,
  });
  await expect(runtime.selectChat(b)).rejects.toMatchObject(notConfigured);
  await expect(runtime.selectChat(b, ref)).rejects.toMatchObject(notConfigured);
  const provider = await runtime.save(b, 0, 'synthetic-sql-key');
  expect(await runtime.selectChat(b)).toMatchObject({
    modelRef: ref,
    providerConfigId: provider.id,
  });
  const videoPreference = await runtime.preference(b, provider.revision, ref, {
    usage: 'video',
    enabled: false,
  });
  expect(await read(b, 'video')).toMatchObject({
    source: 'platform',
    effective: false,
    unavailableReason: 'MODEL_DISABLED',
  });
  expect(await read(a, 'video')).toMatchObject({
    source: 'platform',
    effective: true,
    unavailableReason: null,
  });
  expect(await read(b, 'chat')).toMatchObject({ source: 'platform', effective: true });
  const chatPreference = await runtime.preference(b, videoPreference.revision, ref, {
    usage: 'chat',
    enabled: false,
  });
  await expect(runtime.selectChat(b)).rejects.toMatchObject(invalid);
  const stopped = await runtime.settings(b, chatPreference.revision, { enabled: false });
  expect(await read(b, 'chat')).toMatchObject({
    source: 'platform',
    effective: false,
    unavailableReason: 'PROVIDER_DISABLED',
  });
  await expect(runtime.selectChat(b)).rejects.toMatchObject(disabled);
  await f.pool.query(
    "UPDATE mio_provider_configs SET enabled=true,credential_auth_state='rejected' WHERE id=$1",
    [provider.id],
  );
  expect(await read(b, 'chat')).toMatchObject({
    source: 'platform',
    effective: false,
    unavailableReason: 'PROVIDER_AUTH_REJECTED',
  });
  await expect(runtime.selectChat(b)).rejects.toMatchObject(rejected);
  await f.pool.query("DELETE FROM mio_provider_platform_defaults WHERE usage='chat'");
  expect(await read(b, 'chat')).toMatchObject({
    ...unconfiguredView,
    unavailableReason: 'PROVIDER_AUTH_REJECTED',
  });
  await expect(runtime.selectChat(b)).rejects.toMatchObject(rejected);
  await runtime.settings(b, stopped.revision, { enabled: false });
  expect(await read(b, 'chat')).toMatchObject({
    ...unconfiguredView,
    unavailableReason: 'PROVIDER_DISABLED',
  });
  await expect(runtime.selectChat(b)).rejects.toMatchObject(disabled);
  await f.pool.query(
    "UPDATE mio_provider_configs SET enabled=true,credential_auth_state='valid' WHERE id=$1",
    [provider.id],
  );
  await expect(runtime.selectChat(b)).rejects.toMatchObject(notSet);
  expect(await f.service.catalog(a)).toMatchObject({
    defaults: expect.arrayContaining([
      expect.objectContaining({
        usage: 'video',
        unavailableReason: 'ADAPTER_PENDING',
        effective: false,
      }),
    ]),
  });
});
