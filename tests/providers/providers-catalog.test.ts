import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { IMAGE_DRIVERS } from '../../src/generations/image/contracts.ts';
import { VIDEO_DRIVERS } from '../../src/generations/video/contracts.ts';
import {
  catalogView,
  legacyReference,
  runnableImageModelCandidates,
} from '../../src/providers/catalog.ts';
import {
  deriveImageCapabilityMetadata,
  deriveImageParameterView,
  resolveChatRoute,
  resolveImageRoute,
  resolveVideoRoute,
  validateModelRouteEntry,
  validateRouteImportPayload,
} from '../../src/providers/onelink/router.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import type { PlatformRouteRecord } from '../../src/providers/contracts.ts';
import type { ProviderCatalogState } from '../../src/providers/state.ts';
import {
  legacyPresets,
  legacySource,
  legacyCapabilityProfileById,
  legacyCapabilityProfiles,
} from './fixtures/onelink-legacy-snapshot.ts';
import {
  findFixtureImageRouteConfig,
  findFixtureRoute,
  makeKlingExpandRoute,
} from './fixtures/onelink-routes-fixture.ts';

const VIDEO_ROUTE_CASES = [
  [
    'volcengine-ark-videos',
    '/volc/api/v3/contents/generations/tasks',
    '/volc/api/v3/contents/generations/tasks/{task_id}',
  ],
  ['kling-videos', '/kling/v1/videos/text2video', '/kling/v1/videos/text2video/{task_id}'],
  ['vidu-videos', '/vidu/ent/v2/start-end2video', '/vidu/ent/v2/tasks/{task_id}/creations'],
  ['veo-videos', '/v1beta/models/{model}:predictLongRunning', '/v1beta/operations/{task_id}'],
  [
    'happyhorse-videos',
    '/happyhorse/v1/services/aigc/video-generation/video-synthesis',
    '/happyhorse/v1/tasks/{task_id}',
  ],
] as const;

function makeVideoRoute(
  rawModelId: string,
  [driver, submitPath, queryPathTemplate]: (typeof VIDEO_ROUTE_CASES)[number],
) {
  return {
    rawModelId,
    operation: 'video.generate',
    vendor: driver.replace(/-videos$/, ''),
    driver,
    classification: 'video',
    submitPath,
    queryPathTemplate,
    paramSpec: { supportedModes: ['text_to_video', 'first_frame'] },
    sourceKind: 'protocol-reference',
    source: 'fixture protocol observation',
    sourceVersion: 'v1',
  };
}

it('retains the original 92-entry snapshot only as a migration/test reference', () => {
  expect(legacySource.presetsSha256).toBe(
    '63662a9942d978fba9d1dad025be84078e966441b9e1fcb0782e17b0977041df',
  );
  expect(legacyPresets).toHaveLength(92);
  const digest = createHash('sha256')
    .update(legacyPresets.map((m) => `${m.category}:${m.model_id}`).join('\n'))
    .digest('hex');
  expect(digest).toBe('ef821351cebad6fed67bee93f33bad501416e45add5b6044bd3360be9539b5a5');
  expect(
    Object.fromEntries(
      ['chat', 'image', 'video', 'voice', 'music'].map((category) => [
        category,
        legacyPresets.filter((m) => m.category === category).length,
      ]),
    ),
  ).toEqual({ chat: 55, image: 11, video: 22, voice: 2, music: 2 });
  expect(Object.keys(legacyCapabilityProfileById)).toHaveLength(33);
  expect(
    Object.values(legacyCapabilityProfileById).every((key) => legacyCapabilityProfiles[key]),
  ).toBe(true);
  const emptyCatalog = catalogView({
    id: null,
    models: [],
    preferences: [],
    routes: [],
    catalog_models: [],
    platform_defaults: [],
  });
  expect(emptyCatalog.items).toEqual([]);
  expect(emptyCatalog.defaults).toEqual(
    ['chat', 'image', 'video', 'voice', 'music'].map((usage) => ({
      usage,
      modelRef: null,
      source: null,
      effective: false,
      unavailableReason: 'PROVIDER_NOT_CONFIGURED',
      platformModelRef: null,
      personalFallback: null,
    })),
  );
  expect(emptyCatalog.scenes).toEqual({
    'image.smart_upscale': { available: false, reason: 'PROVIDER_NOT_CONFIGURED' },
    'image.inpaint': { available: false, reason: 'PROVIDER_NOT_CONFIGURED' },
    'image.outpaint': { available: false, reason: 'PROVIDER_NOT_CONFIGURED' },
    'video.smart_upscale_1080p': { available: false, reason: 'PROVIDER_NOT_CONFIGURED' },
    'video.smart_upscale_4k': { available: false, reason: 'PROVIDER_NOT_CONFIGURED' },
    'video.subtitle_remove': { available: false, reason: 'PROVIDER_NOT_CONFIGURED' },
    'chat.vision_understand': { available: false, reason: 'PROVIDER_NOT_CONFIGURED' },
  });
});

it('parses old references without changing case, punctuation or route suffixes', () => {
  expect(legacyReference('onelink:chat:GLM-5.1:route-Q')).toEqual({
    usage: 'chat',
    id: 'GLM-5.1:route-Q',
  });
  expect(legacyReference('onelink:video:future-id')).toEqual({ usage: 'video', id: 'future-id' });
  expect(legacyReference('onelink:unknown:id')).toBeNull();
  expect(legacyReference('onelink:chat:')).toBeNull();
});

it('limits route imports to sourced, implemented vendor drivers and rejects endpoints, pricing or legacy profiles', () => {
  const entry = {
    providerType: 'onelink',
    rawModelId: 'custom-chat-model',
    operation: 'chat',
    vendor: 'openai',
    driver: 'openai-chat',
    classification: 'chat',
    submitPath: '/v1/chat/completions',
    sourceKind: 'protocol-reference',
    source: 'fixture',
    sourceVersion: 'v1',
  };
  expect(validateModelRouteEntry(entry)).toMatchObject({
    providerType: 'onelink',
    rawModelId: 'custom-chat-model',
    operation: 'chat',
    vendor: 'openai',
    driver: 'openai-chat',
    submitPath: '/v1/chat/completions',
  });
  expect(validateRouteImportPayload({ routes: [entry] })).toHaveLength(1);
  for (const cacheRetention of ['none', 'short', 'long'])
    expect(
      validateModelRouteEntry({ ...entry, capabilityMetadata: { cacheRetention } }),
    ).toMatchObject({
      capabilityMetadata: { cacheRetention },
    });
  for (const patch of [
    { driver: 'unknown' },
    { driver: 'gpt-images-v1' },
    { driver: ['openai-chat'] },
    { driver: null },
    { vendor: '' },
    { vendor: 'Invalid Vendor!' },
    { operation: 'image' },
    { submitPath: 'https://other.test/v1/chat/completions' },
    { submitPath: '/v1/../secret' },
    { source: '' },
    { verified: true },
    { endpoint: 'https://other.test' },
    { capabilityMetadata: { price: 0 } },
    { capabilityMetadata: { contextWindow: 0 } },
    { capabilityMetadata: { cacheRetention: '24h' } },
    { capabilityMetadata: { cacheRetention: null } },
    { capabilityMetadata: { cacheRetention: 60 } },
    { classification: 'unknown' },
  ])
    expect(() => validateModelRouteEntry({ ...entry, ...patch })).toThrow('ROUTE_INVALID');
});

it('validates both declared chat limits as positive safe integers and enforces the context ceiling', () => {
  const route = findFixtureRoute('deepseek-v4.1-flash', 'chat');
  for (const value of [1, 393_216, Number.MAX_SAFE_INTEGER]) {
    const capabilityMetadata = { contextWindow: value, maxOutputTokens: value };
    expect(validateModelRouteEntry({ ...route, capabilityMetadata }).capabilityMetadata).toEqual(
      capabilityMetadata,
    );
  }
  for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '393216', null]) {
    for (const field of ['contextWindow', 'maxOutputTokens'])
      expect(() =>
        validateModelRouteEntry({ ...route, capabilityMetadata: { [field]: value } }),
      ).toThrow('ROUTE_INVALID');
  }
  expect(() =>
    validateModelRouteEntry({
      ...route,
      capabilityMetadata: { contextWindow: 384_000, maxOutputTokens: 393_216 },
    }),
  ).toThrow('ROUTE_INVALID');
});

it('accepts only explicit bounded reasoning capability on chat declarations', () => {
  const route = findFixtureRoute('deepseek-v4.1-flash', 'chat');
  for (const metadata of [
    { reasoning: { supported: false } },
    { reasoning: { supported: true } },
    { reasoning: { supported: true }, streamIdleTimeoutMs: 120_000 },
    { reasoning: { supported: true, efforts: ['low', 'high'] }, streamIdleTimeoutMs: 31_000 },
  ])
    expect(
      validateModelRouteEntry({ ...route, capabilityMetadata: metadata }).capabilityMetadata,
    ).toEqual(metadata);
  for (const metadata of [
    { reasoning: null },
    { reasoning: {} },
    { reasoning: { supported: 'true' } },
    { reasoning: { supported: true, defaultEffort: 'low' } },
    { reasoning: { supported: false, efforts: ['low'] } },
    { reasoning: { supported: true, efforts: [] } },
    { reasoning: { supported: true, efforts: ['max'] } },
    { reasoning: { supported: true, efforts: ['high', 'high'] } },
    { streamIdleTimeoutMs: 31_000 },
    { reasoning: { supported: false }, streamIdleTimeoutMs: 31_000 },
    ...[0, 120_001, '90_000', 12.5].map((streamIdleTimeoutMs) => ({
      reasoning: { supported: true },
      streamIdleTimeoutMs,
    })),
  ])
    expect(() => validateModelRouteEntry({ ...route, capabilityMetadata: metadata })).toThrow(
      'ROUTE_INVALID',
    );
  expect(() =>
    validateModelRouteEntry({
      ...findFixtureRoute('doubao-seedream-4.5', 'image.generate'),
      capabilityMetadata: { reasoning: { supported: true } },
    }),
  ).toThrow('ROUTE_INVALID');
});

it('requires an explicit visual chat route for bounded image budgets', () => {
  const entry = {
    rawModelId: 'vision-fixture',
    operation: 'chat',
    vendor: 'openai',
    driver: 'openai-chat',
    classification: 'chat',
    submitPath: '/v1/chat/completions',
    sourceKind: 'protocol-reference',
    source: 'fixture',
    sourceVersion: 'v1',
  };
  for (const [key, maximum] of [
    ['maxRequestImages', 16],
    ['maxRequestImageBytes', 20 * 1024 * 1024],
    ['requestImagePixelBudget', 16_777_216],
    ['requestImageMaxBytes', 10 * 1024 * 1024],
  ] as const) {
    for (const inputModalities of [undefined, ['text']])
      expect(() =>
        validateModelRouteEntry({
          ...entry,
          capabilityMetadata: { ...(inputModalities ? { inputModalities } : {}), [key]: 1 },
        }),
      ).toThrow('ROUTE_INVALID');
    for (const value of [0, maximum + 1, 1.5, '1'])
      expect(() =>
        validateModelRouteEntry({
          ...entry,
          capabilityMetadata: {
            inputModalities: ['text', 'image'],
            allowedInputImageTypes: ['image/jpeg', 'image/png', 'image/webp'],
            [key]: value,
          },
        }),
      ).toThrow('ROUTE_INVALID');
    expect(
      validateModelRouteEntry({
        ...entry,
        capabilityMetadata: {
          inputModalities: ['image', 'text'],
          allowedInputImageTypes: ['image/jpeg', 'image/png', 'image/webp'],
          [key]: maximum,
        },
      }).capabilityMetadata,
    ).toMatchObject({
      inputModalities: ['text', 'image'],
      allowedInputImageTypes: ['image/jpeg', 'image/png', 'image/webp'],
      [key]: maximum,
    });
  }
  for (const modalities of [[], ['image'], ['text', 'image', 'image'], ['text', 'audio']])
    expect(() =>
      validateModelRouteEntry({ ...entry, capabilityMetadata: { inputModalities: modalities } }),
    ).toThrow('ROUTE_INVALID');

  const row: PlatformRouteRecord = {
    provider_type: 'onelink',
    raw_model_id: 'vision-fixture',
    operation: 'chat',
    vendor: 'openai',
    driver: 'openai-chat',
    classification: 'chat',
    submit_path: '/v1/chat/completions',
    edit_path: null,
    query_path_template: null,
    param_spec: {},
    request_defaults: {},
    output_spec: {},
    capability_metadata: {},
    source_kind: 'protocol-reference',
    source: 'fixture',
    source_version: 'v1',
    declaration_version: 1,
    enabled: true,
  };
  expect(resolveChatRoute(row)).toMatchObject({
    inputModalities: ['text'],
    imageBudget: {
      maxRequestImages: 4,
      maxRequestImageBytes: 10 * 1024 * 1024,
      requestImagePixelBudget: 4_194_304,
      requestImageMaxBytes: 5 * 1024 * 1024,
    },
  });
  expect(
    resolveChatRoute({ ...row, capability_metadata: { maxRequestImages: 4 } }),
  ).toBeUndefined();
});

it('accepts only the six fixed video drivers and their fixed route shapes', () => {
  expect(VIDEO_DRIVERS).toEqual([
    'volcengine-ark-videos',
    'kling-videos',
    'vidu-videos',
    'veo-videos',
    'happyhorse-videos',
    'wanxiang-videos',
  ]);
  for (const [index, route] of VIDEO_ROUTE_CASES.entries()) {
    expect(validateModelRouteEntry(makeVideoRoute(`video-fixture-${index}`, route))).toMatchObject({
      operation: 'video.generate',
      driver: route[0],
      classification: 'video',
      capabilityMetadata: {
        video: { modes: ['text_to_video', 'first_frame'], cancellation: { supported: false } },
      },
    });
  }
  const kling = makeVideoRoute('kling-fixture', VIDEO_ROUTE_CASES[1]!);
  for (const patch of [
    { driver: 'unknown-videos' },
    { submitPath: 'https://provider.example/video' },
    { submitPath: '/kling/v1/videos/text2video?script=1' },
    { submitPath: '/kling/v1/videos/image2video' },
    { queryPathTemplate: '/kling/v1/videos/image2video/{task_id}' },
    { editPath: '/kling/v1/videos/edit/{task_id}' },
    { paramSpec: { supportedModes: ['multiframe'] } },
    { paramSpec: { supportedModes: ['text_to_video'], arbitrary: true } },
    { requestDefaults: { baseUrl: 'https://provider.example' } },
    { outputSpec: { downloadScript: 'run()' } },
    { cancelPath: '/cancel' },
    { classification: 'image' },
  ])
    expect(() => validateModelRouteEntry({ ...kling, ...patch })).toThrow('ROUTE_INVALID');
});

it('accepts only the dedicated Kling expand declaration without a generate mode', () => {
  const route = makeKlingExpandRoute('expand-protocol-fixture');
  const { paramSpec } = route;
  expect(validateModelRouteEntry(route).capabilityMetadata.image).toEqual({
    modes: ['outpaint'],
    references: { maxImages: 1 },
    geometry: { unit: 'pixels', edges: ['left', 'top', 'right', 'bottom'] },
    async: paramSpec.async,
  });
  const standardPath = '/kling/v1/images/generations';
  const standardQuery = standardPath + '/{task_id}';
  for (const patch of [
    { submitPath: standardPath },
    { queryPathTemplate: standardQuery },
    { submitPath: standardPath, queryPathTemplate: standardQuery },
    { queryPathTemplate: null },
    { editPath: route.submitPath },
    { requestDefaults: { referenceFormat: 'image_list' } },
    { paramSpec: { ...paramSpec, supportedOperations: ['generate', 'outpaint'] } },
    { paramSpec: { ...paramSpec, maxReferenceImages: 0 } },
    { paramSpec: { ...paramSpec, maxReferenceImages: 2 } },
    { paramSpec: { ...paramSpec, allowGenerateReferences: true } },
    { paramSpec: { ...paramSpec, allowOutpaintGeometry: false } },
    { paramSpec: { ...paramSpec, allowMaskPng: true } },
    { paramSpec: { ...paramSpec, requiresAsync: false } },
    { paramSpec: { ...paramSpec, async: null } },
    { paramSpec: { ...paramSpec, async: { ...paramSpec.async, operations: ['generate'] } } },
    { paramSpec: { ...paramSpec, async: { ...paramSpec.async, maxQueries: 0 } } },
    { paramSpec: { ...paramSpec, async: { ...paramSpec.async, maxQueries: 201 } } },
    { paramSpec: { ...paramSpec, async: { ...paramSpec.async, maxAgeSeconds: 0 } } },
    { paramSpec: { ...paramSpec, async: { ...paramSpec.async, maxAgeSeconds: 86_401 } } },
    {
      driver: 'vidu-images',
      submitPath: '/vidu/expand',
      queryPathTemplate: '/vidu/expand/{task_id}',
    },
  ]) {
    expect(() => validateModelRouteEntry({ ...route, ...patch }), JSON.stringify(patch)).toThrow(
      'ROUTE_INVALID',
    );
  }
  for (const [maxQueries, maxAgeSeconds] of [
    [1, 1],
    [200, 86_400],
  ]) {
    expect(() =>
      validateModelRouteEntry({
        ...route,
        paramSpec: { ...paramSpec, async: { ...paramSpec.async, maxQueries, maxAgeSeconds } },
      }),
    ).not.toThrow();
  }
  expect(() =>
    validateModelRouteEntry({
      ...findFixtureRoute('image-kling-v3', 'image.generate'),
      submitPath: route.submitPath,
      queryPathTemplate: route.queryPathTemplate,
    }),
  ).toThrow('ROUTE_INVALID');
});

it('validates explicit image route paramSpec, edit/mask/outpaint gates, and derives capability metadata', () => {
  const gptFixture = findFixtureRoute('gpt-image-2', 'image.generate');
  const gptRouteConfig = findFixtureImageRouteConfig('gpt-image-2');
  const validated = validateModelRouteEntry(gptFixture);
  expect(validated.driver).toBe('openai-images');
  expect(deriveImageCapabilityMetadata(gptRouteConfig.paramSpec)).toEqual({
    modes: ['generate', 'edit'],
    references: { maxImages: 16 },
    mask: { format: 'png' },
  });
  expect(validated.capabilityMetadata).toEqual({
    image: {
      modes: ['generate', 'edit'],
      references: { maxImages: 16 },
      mask: { format: 'png' },
    },
  });

  const withOutpaint = validateModelRouteEntry({
    ...gptFixture,
    paramSpec: {
      ...gptFixture.paramSpec!,
      supportedOperations: ['generate', 'edit', 'outpaint'],
      allowOutpaintGeometry: true,
    },
  });
  expect(withOutpaint.capabilityMetadata).toMatchObject({
    image: {
      modes: ['generate', 'edit', 'outpaint'],
      geometry: { unit: 'pixels', edges: ['left', 'top', 'right', 'bottom'] },
    },
  });

  for (const bad of [
    { ...gptFixture, capabilityMetadata: { cacheRetention: 'long' } },
    // edit without editPath
    { ...gptFixture, editPath: null },
    // edit with 0 maxReferenceImages
    {
      ...gptFixture,
      paramSpec: { ...gptFixture.paramSpec!, maxReferenceImages: 0 },
    },
    // outpaint without allowOutpaintGeometry
    {
      ...gptFixture,
      paramSpec: {
        ...gptFixture.paramSpec!,
        supportedOperations: ['generate', 'outpaint'],
        allowOutpaintGeometry: false,
      },
    },
    // async without queryPathTemplate
    {
      ...gptFixture,
      paramSpec: {
        ...gptFixture.paramSpec!,
        requiresAsync: true,
        async: { operations: ['generate'], maxQueries: 8, maxAgeSeconds: 600 },
      },
    },
    // legacy profile rejected
    { ...gptFixture, driver: 'gpt-images-v1' },
    { ...gptFixture, driver: 'seedream-4-images-v1' },
    { ...gptFixture, driver: 'vidu-image-v1' },
    { ...gptFixture, driver: 'kling-image-v1' },
  ])
    expect(() => validateModelRouteEntry(bad)).toThrow('ROUTE_INVALID');
});

it('requires a non-catalog route source kind and never treats catalog membership as protocol evidence', () => {
  const entry = {
    providerType: 'onelink',
    rawModelId: 'source-kind-model',
    operation: 'chat',
    vendor: 'openai',
    driver: 'openai-chat',
    classification: 'chat',
    submitPath: '/v1/chat/completions',
    sourceKind: 'protocol-reference',
    source: 'onelink-v1-models',
    sourceVersion: 'v1',
  };
  expect(() => validateModelRouteEntry(entry)).toThrow('ROUTE_INVALID');
  for (const sourceKind of [undefined, 'catalog-membership', 'catalog', 'protocol', 'runtime'])
    expect(() =>
      validateModelRouteEntry({ ...entry, sourceKind, source: 'operator-runbook' }),
    ).toThrow('ROUTE_INVALID');
  expect(
    validateModelRouteEntry({ ...entry, sourceKind: 'runtime-observation', source: 'test-run-42' }),
  ).toMatchObject({ sourceKind: 'runtime-observation' });
});

it('validates schema tables, image drivers, and keeps incomplete async routes ADAPTER_PENDING in catalogView', () => {
  expect(IMAGE_DRIVERS).toEqual([
    'openai-images',
    'volcengine-ark-images',
    'vidu-images',
    'kling-images',
    'gemini-images',
  ]);
  expect(providerSchemaSQL).toContain('CREATE TABLE IF NOT EXISTS mio_provider_model_routes');
  expect(providerSchemaSQL).toContain(
    'CREATE TABLE IF NOT EXISTS mio_provider_model_verifications',
  );
  expect(providerSchemaSQL).toContain(
    'ALTER TABLE mio_provider_model_verifications DROP COLUMN IF EXISTS adaptation_origin',
  );

  const klingEntry = validateModelRouteEntry(findFixtureRoute('image-kling-v3', 'image.generate'));
  expect(
    resolveImageRoute({
      provider_type: klingEntry.providerType,
      raw_model_id: klingEntry.rawModelId,
      operation: klingEntry.operation,
      vendor: klingEntry.vendor,
      driver: klingEntry.driver,
      classification: klingEntry.classification,
      submit_path: klingEntry.submitPath,
      edit_path: klingEntry.editPath,
      query_path_template: klingEntry.queryPathTemplate,
      param_spec: klingEntry.paramSpec,
      request_defaults: klingEntry.requestDefaults,
      output_spec: klingEntry.outputSpec,
      capability_metadata: klingEntry.capabilityMetadata,
      source_kind: klingEntry.sourceKind,
      source: klingEntry.source,
      source_version: klingEntry.sourceVersion,
      declaration_version: 1,
      enabled: true,
    }),
  ).toMatchObject({
    vendor: 'kling',
    profile: 'kling-images',
    asyncReady: true,
  });

  const now = new Date('2026-11-15T00:00:00.000Z');
  const modelKey = '00000000-0000-4000-8000-000000000099';
  const platformModel = (
    model_key: string,
    raw_model_id: string,
    category: 'chat' | 'image' | 'video',
  ) => ({
    model_key,
    raw_model_id,
    category,
    provider_type: 'onelink' as const,
    display_label: null,
    vendor_label: null,
    description: null,
    supplier_metadata: {},
    user_visible: true,
    call_notes: null,
    origin_source: 'route-import' as const,
    updated_by: null,
    created_at: '',
    updated_at: '',
  });
  const baseState = {
    id: '00000000-0000-4000-8000-000000000001',
    owner_id: 'owner-1',
    enabled: true,
    default_image_watermark: false,
    default_video_watermark: false,
    revision: 1,
    credential_version: 1,
    cipher_format: 1,
    master_key_id: 'k1',
    nonce: Buffer.alloc(12),
    ciphertext: Buffer.alloc(16),
    auth_tag: Buffer.alloc(16),
    discovery: null,
    catalog_version: 1,
    catalog_credential_version: 1,
    catalog_succeeded_at: now,
    latest_refresh_seq: 1,
    last_attempt_seq: 1,
    last_attempt_credential_version: 1,
    last_attempt_started_at: now,
    last_attempt_finished_at: now,
    last_attempt_status: 'connected' as const,
    last_attempt_error_code: null,
    credential_auth_state: 'valid' as const,
    models: [
      {
        model_key: modelKey,
        raw_model_id: 'image-kling-v3',
        legacy_ref: null,
        unavailable_reason: null,
        supplier_metadata: {},
        metadata_source: 'onelink-v1-models',
        credential_version: 1,
        catalog_version: 1,
        first_seen_at: now.toISOString(),
        last_seen_at: now.toISOString(),
        membership_state: 'current' as const,
        display_name: null,
        description_override: null,
      },
    ],
    catalog_models: [platformModel(modelKey, 'image-kling-v3', 'image')],
    preferences: [],
    platform_defaults: [],
  };

  // Disabled or corrupted async route (missing query_path_template) stays ADAPTER_PENDING
  const incompleteState = {
    ...baseState,
    routes: [
      {
        provider_type: 'onelink',
        raw_model_id: 'image-kling-v3',
        operation: 'image.generate',
        vendor: 'kling',
        driver: 'kling-images',
        classification: 'image',
        submit_path: '/kling/v1/images/generations',
        edit_path: null,
        query_path_template: null,
        param_spec: klingEntry.paramSpec as unknown as Record<string, unknown>,
        request_defaults: klingEntry.requestDefaults,
        output_spec: klingEntry.outputSpec as unknown as Record<string, unknown>,
        capability_metadata: {},
        source_kind: klingEntry.sourceKind,
        source: klingEntry.source,
        source_version: klingEntry.sourceVersion,
        declaration_version: 1,
        enabled: true,
      },
    ],
  } satisfies ProviderCatalogState;
  const incompleteView = catalogView(incompleteState);
  expect(incompleteView.items[0]?.image).toMatchObject({
    parameters: null,
    runnable: false,
    unavailableReason: 'ADAPTER_PENDING',
  });
  expect(incompleteView.items[0]?.image.parameters).toBeNull();
  expect(runnableImageModelCandidates(incompleteState, false)).toEqual([]);

  const completeState = {
    ...baseState,
    routes: [
      {
        provider_type: 'onelink',
        raw_model_id: 'image-kling-v3',
        operation: 'image.generate',
        vendor: 'kling',
        driver: 'kling-images',
        classification: 'image',
        submit_path: klingEntry.submitPath,
        edit_path: klingEntry.editPath,
        query_path_template: klingEntry.queryPathTemplate,
        param_spec: klingEntry.paramSpec as unknown as Record<string, unknown>,
        request_defaults: klingEntry.requestDefaults,
        output_spec: klingEntry.outputSpec as unknown as Record<string, unknown>,
        capability_metadata: klingEntry.capabilityMetadata,
        source_kind: klingEntry.sourceKind,
        source: klingEntry.source,
        source_version: klingEntry.sourceVersion,
        declaration_version: 2,
        enabled: true,
      },
    ],
    verifications: [
      {
        provider_id: baseState.id,
        raw_model_id: 'image-kling-v3',
        operation: 'image.generate',
        driver: 'kling-images',
        declaration_version: 2,
        verification_status: 'verified',
        verified_at: now.toISOString(),
        verification_evidence: JSON.stringify({ runId: 'run-1' }),
        tested_tuple: {
          modelId: 'image-kling-v3',
          modelKey,
          operation: 'image.generate',
          profile: 'kling-images',
          credentialVersion: 1,
          catalogVersion: 1,
          adaptationVersion: 2,
        },
      },
    ],
  } satisfies ProviderCatalogState;
  const completeView = catalogView(completeState);
  expect(completeView.scenes).toEqual({
    'image.smart_upscale': { available: false, reason: 'SCENE_NOT_ENABLED' },
    'image.inpaint': { available: false, reason: 'SCENE_NOT_ENABLED' },
    'image.outpaint': { available: false, reason: 'SCENE_NOT_ENABLED' },
    'video.smart_upscale_1080p': { available: false, reason: 'SCENE_NOT_ENABLED' },
    'video.smart_upscale_4k': { available: false, reason: 'SCENE_NOT_ENABLED' },
    'video.subtitle_remove': { available: false, reason: 'SCENE_NOT_ENABLED' },
    'chat.vision_understand': { available: false, reason: 'SCENE_NOT_ENABLED' },
  });
  const binding = {
    enabled: true,
    revision: 1,
    models: [
      {
        raw_model_id: 'image-kling-v3',
        model_key: modelKey,
        priority: 0,
        routes: completeState.routes.map((route) => ({
          ...route,
          param_spec: { ...route.param_spec!, allowedSizes: ['1K'] },
        })),
      },
    ],
  };
  expect(
    catalogView({
      ...completeState,
      scene_bindings: [
        { ...binding, scene_key: 'image.smart_upscale' },
        { ...binding, scene_key: 'image.inpaint' },
        { ...binding, scene_key: 'image.outpaint' },
      ],
    }).scenes,
  ).toEqual({
    'image.smart_upscale': { available: true, supportedSizes: ['2K', '3K', '4K'] },
    'image.inpaint': { available: true },
    'image.outpaint': { available: true },
    'video.smart_upscale_1080p': { available: false, reason: 'SCENE_NOT_ENABLED' },
    'video.smart_upscale_4k': { available: false, reason: 'SCENE_NOT_ENABLED' },
    'video.subtitle_remove': { available: false, reason: 'SCENE_NOT_ENABLED' },
    'chat.vision_understand': { available: false, reason: 'SCENE_NOT_ENABLED' },
  });
  const primary = binding.models[0]!;
  for (const routes of [
    [],
    primary.routes.map((route) => ({ ...route, enabled: false })),
    primary.routes.map((route) => ({ ...route, submit_path: '/invalid' })),
  ]) {
    const unavailable = catalogView({
      ...completeState,
      scene_bindings: [
        { ...binding, scene_key: 'image.smart_upscale', models: [{ ...primary, routes }] },
      ],
    });
    expect(unavailable.scenes['image.smart_upscale']).toEqual({
      available: false,
      reason: 'SCENE_MODEL_UNAVAILABLE',
    });
  }
  const klingRouteConfig = findFixtureImageRouteConfig('image-kling-v3');
  const expectedKlingParams = deriveImageParameterView(klingRouteConfig);
  expect(completeView.items[0]).toMatchObject({
    category: 'image',
    classificationSource: `route:${klingEntry.source}@${klingEntry.sourceVersion}`,
    image: {
      parameters: expectedKlingParams,
      runnable: true,
      unavailableReason: null,
      adaptation: {
        vendor: 'kling',
        profile: 'kling-images',
        declarationVersion: 2,
        verification: { status: 'verified' },
      },
    },
  });
  expect(completeView.items[0]?.image.parameters).toEqual(expectedKlingParams);
  expect(runnableImageModelCandidates(completeState, false)).toMatchObject([
    { modelRef: `onelink:model:${modelKey}`, modelId: 'image-kling-v3', name: 'image-kling-v3' },
  ]);
  // Mutating returned arrays must not affect subsequent derivations
  expectedKlingParams.allowedAspectRatios.push('99:1');
  expect(deriveImageParameterView(klingRouteConfig).allowedAspectRatios).not.toContain('99:1');
  expect('origin' in (completeView.items[0]?.image?.adaptation ?? {})).toBe(false);

  // Restricted image route exposes exact admin-configured parameter bounds; chat-only model returns parameters: null
  const seedreamBase = findFixtureRoute('doubao-seedream-4.5', 'image.generate');
  const restrictedEntry = validateModelRouteEntry({
    ...seedreamBase,
    paramSpec: {
      ...seedreamBase.paramSpec!,
      allowedInputImageTypes: ['image/webp'],
      allowedSizes: ['2K'],
      allowCustomDimensions: false,
      allowedAspectRatios: ['16:9'],
      maxN: 2,
    },
    requestDefaults: {
      ...seedreamBase.requestDefaults!,
      defaultSize: '2K',
    },
  });
  const chatEntry = validateModelRouteEntry(findFixtureRoute('deepseek-v4.1-flash', 'chat'));
  const chatModelKey = '00000000-0000-4000-8000-000000000098';
  const restrictedModelKey = '00000000-0000-4000-8000-000000000097';
  const restrictedState = {
    ...baseState,
    models: [
      {
        ...baseState.models[0]!,
        model_key: restrictedModelKey,
        raw_model_id: 'doubao-seedream-4.5',
        display_name: 'Personal Seedream',
      },
      {
        ...baseState.models[0]!,
        model_key: chatModelKey,
        raw_model_id: 'deepseek-v4.1-flash',
      },
    ],
    catalog_models: [
      {
        ...platformModel(restrictedModelKey, restrictedEntry.rawModelId, 'image'),
        display_label: 'Platform Seedream',
      },
      platformModel(chatModelKey, chatEntry.rawModelId, 'chat'),
    ],
    routes: [
      {
        provider_type: 'onelink',
        raw_model_id: restrictedEntry.rawModelId,
        operation: restrictedEntry.operation,
        vendor: restrictedEntry.vendor,
        driver: restrictedEntry.driver,
        classification: restrictedEntry.classification,
        submit_path: restrictedEntry.submitPath,
        edit_path: restrictedEntry.editPath,
        query_path_template: restrictedEntry.queryPathTemplate,
        param_spec: restrictedEntry.paramSpec,
        request_defaults: restrictedEntry.requestDefaults,
        output_spec: restrictedEntry.outputSpec,
        capability_metadata: restrictedEntry.capabilityMetadata,
        source_kind: restrictedEntry.sourceKind,
        source: restrictedEntry.source,
        source_version: restrictedEntry.sourceVersion,
        declaration_version: 1,
        enabled: true,
      },
      {
        provider_type: 'onelink',
        raw_model_id: chatEntry.rawModelId,
        operation: chatEntry.operation,
        vendor: chatEntry.vendor,
        driver: chatEntry.driver,
        classification: chatEntry.classification,
        submit_path: chatEntry.submitPath,
        edit_path: chatEntry.editPath,
        query_path_template: chatEntry.queryPathTemplate,
        param_spec: chatEntry.paramSpec,
        request_defaults: chatEntry.requestDefaults,
        output_spec: chatEntry.outputSpec,
        capability_metadata: chatEntry.capabilityMetadata,
        source_kind: chatEntry.sourceKind,
        source: chatEntry.source,
        source_version: chatEntry.sourceVersion,
        declaration_version: 1,
        enabled: true,
      },
    ],
  } satisfies ProviderCatalogState;
  const restrictedView = catalogView(restrictedState);
  const restrictedItem = restrictedView.items.find((i) => i.modelId === 'doubao-seedream-4.5');
  const chatOnlyItem = restrictedView.items.find((i) => i.modelId === 'deepseek-v4.1-flash');
  expect(restrictedItem).not.toHaveProperty('reasoning');
  expect(chatOnlyItem?.reasoning).toEqual({ supported: false });
  expect(restrictedItem?.image.parameters).toEqual({
    allowedInputImageTypes: ['image/webp'],
    allowedAspectRatios: ['16:9'],
    allowedSizes: ['2K'],
    defaultSize: '2K',
    maxN: 2,
    maxReferenceImages: 14,
  });
  expect(chatOnlyItem?.image.parameters).toBeNull();
  expect(runnableImageModelCandidates(restrictedState, false)).toMatchObject([
    {
      modelRef: restrictedItem!.modelRef,
      modelId: restrictedItem!.modelId,
      name: 'Personal Seedream',
    },
  ]);
  expect(restrictedItem?.name).toBe('Personal Seedream');
  expect(runnableImageModelCandidates({ ...restrictedState, models: [] }, false)).toMatchObject([
    { modelId: restrictedEntry.rawModelId, name: 'Platform Seedream' },
  ]);
  const hiddenImage = { ...restrictedState.catalog_models[0]!, user_visible: false };
  expect(
    runnableImageModelCandidates({ ...restrictedState, catalog_models: [hiddenImage] }, false),
  ).toEqual([]);
  const disabledRoute = { ...restrictedState.routes[0]!, enabled: false };
  expect(
    runnableImageModelCandidates({ ...restrictedState, routes: [disabledRoute] }, false),
  ).toEqual([]);
  const disabledImageState: ProviderCatalogState = {
    ...restrictedState,
    preferences: [
      {
        raw_model_id: restrictedEntry.rawModelId,
        model_ref: null,
        usage: 'image',
        enabled: false,
        is_default: false,
      },
    ],
  };
  expect(catalogView(disabledImageState, 'image').items[0]?.image).toMatchObject({
    runnable: false,
    unavailableReason: 'MODEL_DISABLED',
    parameters: restrictedItem?.image.parameters,
  });
  expect(runnableImageModelCandidates(disabledImageState, false)).toEqual([]);

  const videoEntry = validateModelRouteEntry(
    makeVideoRoute('catalog-video-fixture', VIDEO_ROUTE_CASES[0]!),
  );
  const videoRouteRecord: PlatformRouteRecord = {
    provider_type: 'onelink',
    raw_model_id: videoEntry.rawModelId,
    operation: 'video.generate',
    vendor: videoEntry.vendor,
    driver: videoEntry.driver,
    classification: 'video',
    submit_path: videoEntry.submitPath,
    edit_path: null,
    query_path_template: videoEntry.queryPathTemplate,
    param_spec: videoEntry.paramSpec,
    request_defaults: videoEntry.requestDefaults,
    output_spec: videoEntry.outputSpec,
    capability_metadata: videoEntry.capabilityMetadata,
    source_kind: videoEntry.sourceKind,
    source: videoEntry.source,
    source_version: videoEntry.sourceVersion,
    declaration_version: 1,
    enabled: true,
  };
  expect(resolveVideoRoute(videoRouteRecord)).toMatchObject({
    operation: 'video.generate',
    profile: 'volcengine-ark-videos',
    enabled: true,
  });
  const videoModelKey = '00000000-0000-4000-8000-000000000096';
  const videoView = catalogView({
    ...baseState,
    models: [
      {
        ...baseState.models[0]!,
        model_key: videoModelKey,
        raw_model_id: videoEntry.rawModelId,
      },
    ],
    preferences: [
      {
        raw_model_id: videoEntry.rawModelId,
        model_ref: null,
        usage: 'video',
        enabled: true,
        is_default: false,
      },
    ],
    catalog_models: [platformModel(videoModelKey, videoEntry.rawModelId, 'video')],
    routes: [videoRouteRecord],
  });
  expect(videoView.items[0]?.video).toMatchObject({
    runnable: false,
    unavailableReason: 'ADAPTER_PENDING',
    modes: [
      { mode: 'text_to_video', supported: false },
      { mode: 'first_frame', supported: false },
    ],
    cancellation: { supported: false },
    adaptation: { implementation: 'pending' },
  });
});

it('accepts only integral async image route budgets between 1 and 200', () => {
  const fixture = findFixtureRoute('image-kling-v3', 'image.generate');
  const routeWith = (maxQueries: number) => ({
    ...fixture,
    paramSpec: {
      ...fixture.paramSpec,
      async: { operations: ['generate'], maxQueries, maxAgeSeconds: 600 },
    },
  });
  for (const count of [1, 17, 120, 200]) {
    const result = validateModelRouteEntry(routeWith(count));
    expect(result.capabilityMetadata.image?.async?.maxQueries).toBe(count);
  }
  for (const count of [0, 1.5, 201, Number.MAX_VALUE])
    expect(() => validateModelRouteEntry(routeWith(count))).toThrow('ROUTE_INVALID');
});

it.each([
  ['gpt-image-2', '1024x1024'],
  ['doubao-seedream-4.5', '2K'],
  ['image-vidu-q2', '1080p'],
  ['image-kling-v3', '2K'],
])('rejects an imported default outside the declared sizes for %s', (modelId, defaultSize) => {
  const fixture = findFixtureRoute(modelId, 'image.generate');
  const route = {
    ...fixture,
    paramSpec: { ...fixture.paramSpec, allowedSizes: [defaultSize] },
    requestDefaults: { ...fixture.requestDefaults, defaultSize },
  };
  expect(validateRouteImportPayload([route])[0]?.requestDefaults.defaultSize).toBe(defaultSize);
  expect(() =>
    validateRouteImportPayload([
      { ...route, requestDefaults: { ...route.requestDefaults, defaultSize: 'unlisted-size' } },
    ]),
  ).toThrow('ROUTE_INVALID');
});

it('keeps valid custom defaults outside a non-matrix size list and preserves defaults without a list', () => {
  const fixture = findFixtureRoute('gpt-image-2', 'image.generate');
  const requestDefaults = { ...fixture.requestDefaults, defaultSize: '1280x1280' };
  expect(validateModelRouteEntry({ ...fixture, requestDefaults }).requestDefaults).toEqual(
    requestDefaults,
  );
  expect(
    deriveImageParameterView({ ...findFixtureImageRouteConfig('gpt-image-2'), requestDefaults }),
  ).toMatchObject({ defaultSize: '1280x1280' });
  expect(() =>
    validateModelRouteEntry({
      ...fixture,
      requestDefaults: { ...requestDefaults, defaultSize: '1281x1280' },
    }),
  ).toThrow('ROUTE_INVALID');
  const seedream = findFixtureRoute('doubao-seedream-4.5', 'image.generate');
  expect(
    validateModelRouteEntry({
      ...seedream,
      paramSpec: { ...seedream.paramSpec, allowedSizes: null },
    }).requestDefaults.defaultSize,
  ).toBe('2K');
});

it('validates resolutionSizeMap single-source invariants and rejects unsupported drivers or mismatched lists', () => {
  const gptFixture = findFixtureRoute('gpt-image-2', 'image.generate');
  const map = {
    '1K': { '1:1': '1024x1024', '16:9': '1408x800' },
    '1.5K': { '1:1': '1536x1536', '16:9': '2048x1152' },
    '4K': { '1:1': '4096x4096', '21:9': '6240x2656' },
  };
  const valid = validateModelRouteEntry({
    ...gptFixture,
    rawModelId: 'gpt-image-2-matrix',
    paramSpec: {
      ...gptFixture.paramSpec!,
      allowedSizes: ['1K', '1.5K', '4K', 'auto'],
      allowedAspectRatios: ['1:1', '16:9', '21:9'],
      resolutionSizeMap: map,
    },
    requestDefaults: { defaultSize: '1.5K', responseFormat: 'b64_json' },
  });
  expect(valid.paramSpec.resolutionSizeMap).toEqual(map);
  expect(() =>
    validateModelRouteEntry({
      ...gptFixture,
      paramSpec: valid.paramSpec,
      requestDefaults: { ...valid.requestDefaults, defaultSize: '1280x1280' },
    }),
  ).toThrow('ROUTE_INVALID');
  expect(
    deriveImageParameterView({
      driver: 'openai-images',
      vendor: 'openai',
      submitPath: valid.submitPath,
      editPath: valid.editPath,
      queryPathTemplate: null,
      requiresAsync: false,
      paramSpec: valid.paramSpec as never,
      requestDefaults: valid.requestDefaults as never,
      outputSpec: valid.outputSpec as never,
    }),
  ).toEqual({
    allowedInputImageTypes: ['image/jpeg', 'image/png', 'image/webp'],
    allowedAspectRatios: ['1:1', '16:9', '21:9'],
    allowedSizes: ['1K', '1.5K', '4K', 'auto'],
    defaultSize: '1.5K',
    maxN: 10,
    maxReferenceImages: 16,
  });

  const viduFixture = findFixtureRoute('image-vidu-q2', 'image.generate');
  expect(() =>
    validateModelRouteEntry({
      ...viduFixture,
      rawModelId: 'vidu-bad-matrix',
      paramSpec: {
        ...viduFixture.paramSpec!,
        allowedSizes: ['2K'],
        allowedAspectRatios: ['16:9'],
        resolutionSizeMap: { '2K': { '16:9': '2048x1152' } },
      },
    }),
  ).toThrow('ROUTE_INVALID');

  for (const broken of [
    {
      paramSpec: {
        ...gptFixture.paramSpec!,
        allowedSizes: ['1K'],
        allowedAspectRatios: ['1:1', '16:9', '21:9'],
        resolutionSizeMap: map,
      },
    },
    {
      paramSpec: {
        ...gptFixture.paramSpec!,
        allowedSizes: ['1K', '1.5K', '4K'],
        allowedAspectRatios: ['1:1', '16:9'],
        resolutionSizeMap: map,
      },
    },
    {
      paramSpec: {
        ...gptFixture.paramSpec!,
        allowedSizes: ['1K', '1.5K', '4K'],
        allowedAspectRatios: ['1:1', '16:9', '21:9'],
        resolutionSizeMap: map,
      },
      requestDefaults: { defaultSize: '2K' },
    },
    {
      paramSpec: {
        ...gptFixture.paramSpec!,
        allowedSizes: ['1K'],
        allowedAspectRatios: ['1:1'],
        resolutionSizeMap: { '1K': { '1:1': '32x32' } },
      },
    },
    {
      paramSpec: {
        ...gptFixture.paramSpec!,
        allowedSizes: ['auto'],
        allowedAspectRatios: ['1:1'],
        resolutionSizeMap: { auto: { '1:1': '1024x1024' } },
      },
    },
  ]) {
    expect(() =>
      validateModelRouteEntry({
        ...gptFixture,
        rawModelId: 'gpt-image-2-bad-matrix',
        ...broken,
      }),
    ).toThrow('ROUTE_INVALID');
  }
});
