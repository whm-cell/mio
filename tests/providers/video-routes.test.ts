import { expect, it } from 'vitest';
import { legacyVideoRouteEntries } from '../../scripts/service/legacy-video-routes.ts';
import { mediaTemplateSeeds } from '../../src/admin/media-protocols.ts';
import { legacyVideoInputs } from '../../src/assets/media-formats.ts';
import {
  resolveVideoRoute,
  validateModelRouteEntry,
  validateRouteImportPayload,
} from '../../src/providers/onelink/router.ts';
import {
  parseLiveVideoRoute,
  validateLiveVideoRoute,
  diagnoseVideoParameters,
  videoCapabilityModes,
  videoBusinessCapabilities,
  videoBusinessParameters,
  validateVideoRouteConfig,
  videoRouteRuntimeAvailable,
} from '../../src/providers/onelink/video-route.ts';
import type { VideoRequestParameters } from '../../src/generations/video/contracts.ts';
import { ProviderError } from '../../src/providers/contracts.ts';
import {
  planUpscaleRoute,
  planVideoSceneRoute,
  selectUpscaleDuration,
  selectUpscaleFormat,
  upscaleTarget,
} from '../../src/generations/video/upscale.ts';
import {
  findDynamicSceneDefinition,
  readySceneBindingModels,
} from '../../src/providers/scene-routing.ts';
import type { PlatformRouteRecord, VideoRouteConfig } from '../../src/providers/contracts.ts';

const MODELS = [
  'doubao-seedance-1.5-pro',
  'doubao-seedance-2.0',
  'doubao-seedance-2-0',
  'doubao-seedance-2-0-260128',
  'doubao-seedance-2-5-260628',
  'doubao-seedance-2-0-mini-260615',
  'doubao-seedance-2-0-fast',
  'doubao-seedance-2-0-fast-260128',
  'doubao-seedance-2-0-fast-v1',
  'vega-1.5-pro',
  'vega-1.0-pro',
  'video-kling-v3',
  'video-kling-v3-omni',
  'kling-v2-5-turbo',
  'video-viduq3-pro',
  'video-vidu-q2',
  'veo-3.1',
  'veo-3.1-fast',
  'happyhorse-1.0-t2v',
  'happyhorse-1.0-i2v',
  'happyhorse-1.0-r2v',
  'happyhorse-1.0-video-edit',
  'happyhorse-1.1-t2v',
  'happyhorse-1.1-i2v',
  'happyhorse-1.1-r2v',
  'happyhorse-1.1-video-edit',
];

function route(model: string): VideoRouteConfig {
  const declaration = legacyVideoRouteEntries([model])[0]!;
  const result = validateVideoRouteConfig({
    ...declaration,
    editPath: null,
    requestDefaults: {},
    outputSpec: {},
  });
  expect(result).toBeDefined();
  return result!;
}

function input(patch: Partial<VideoRequestParameters> = {}): VideoRequestParameters {
  return { mode: 'text_to_video', prompt: 'A paper boat floats on a quiet lake.', ...patch };
}

function storedRoute(
  declaration: ReturnType<typeof legacyVideoRouteEntries>[number],
): PlatformRouteRecord {
  return {
    provider_type: 'onelink',
    raw_model_id: declaration.rawModelId,
    operation: declaration.operation,
    vendor: declaration.vendor,
    driver: declaration.driver,
    classification: declaration.classification,
    submit_path: declaration.submitPath,
    edit_path: null,
    query_path_template: declaration.queryPathTemplate,
    param_spec: { ...declaration.paramSpec },
    request_defaults: {},
    output_spec: {},
    capability_metadata: {
      video: { modes: declaration.paramSpec.supportedModes, cancellation: { supported: false } },
    },
    source_kind: declaration.sourceKind,
    source: declaration.source,
    source_version: declaration.sourceVersion,
    declaration_version: 1,
    enabled: true,
  };
}

it('migrates only 26 exact discovered identities with independently validated sourced declarations', () => {
  const declarations = legacyVideoRouteEntries([
    ...MODELS,
    'unknown',
    'kling-v2.5-turbo',
    'doubao-seedance-2.0-fast',
  ]);
  expect(declarations).toHaveLength(26);
  expect(new Set(declarations.map((item) => item.rawModelId)).size).toBe(26);
  for (const declaration of declarations) {
    expect(validateModelRouteEntry(declaration)).toMatchObject({
      operation: 'video.generate',
      rawModelId: declaration.rawModelId,
      capabilityMetadata: { video: { modes: declaration.paramSpec.supportedModes } },
    });
    expect(resolveVideoRoute(storedRoute(declaration))).toMatchObject({
      route: { paramSpec: { supportedModes: declaration.paramSpec.supportedModes } },
    });
    expect(declaration.sourceVersion).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(declaration.paramSpec.parameters).toBeDefined();
  }
  expect(legacyVideoRouteEntries(['future-Seedance', 'Vega 1.5 Pro', 'kling-v2.5-turbo'])).toEqual(
    [],
  );
});

it('keeps ROUTE_INVALID stable and explains the failed video rule without echoing input', () => {
  const seed = legacyVideoRouteEntries(['doubao-seedance-2-0'])[0]!;
  const spec = seed.paramSpec;
  const parameters = spec.parameters!;
  const allowedInputMedia = { ...parameters.allowedInputMedia, video: ['video/private'] };
  const reasons = new Set<string>();
  const cases = [
    ['rawModelId', { rawModelId: 'private/model' }],
    ['driver', { driver: 'private-driver' }],
    ['submitPath', { submitPath: 'https://private.invalid/tasks' }],
    ['queryPathTemplate', { queryPathTemplate: '/private/{task_id}' }],
    ['supportedModes', { paramSpec: { ...spec, supportedModes: ['private-mode'] } }],
    ['maxInputs', { paramSpec: { ...spec, parameters: { ...parameters, maxInputs: 17 } } }],
    [
      'allowedInputMedia.video',
      { paramSpec: { ...spec, parameters: { ...parameters, allowedInputMedia } } },
    ],
    [
      'capabilityMetadata.video.modes',
      {
        capabilityMetadata: {
          video: { modes: ['private-mode'], cancellation: { supported: false } },
        },
      },
    ],
  ] as const;
  for (const [field, patch] of cases) {
    let failure: ProviderError | undefined;
    try {
      validateModelRouteEntry({ ...seed, ...patch });
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      failure = error;
    }
    expect(failure, field).toMatchObject({
      status: 400,
      code: 'ROUTE_INVALID',
      message: 'ROUTE_INVALID',
      publicMessage: expect.stringContaining(field),
    });
    expect(failure!.publicMessage).not.toContain('private');
    reasons.add(failure!.publicMessage!);
  }
  expect(reasons.size).toBe(cases.length);
});

it('requires exact registered media lists for every live video input budget', () => {
  const seed = legacyVideoRouteEntries(['doubao-seedance-2-0'])[0]!;
  const formats = { image: ['image/tiff'], video: ['video/quicktime'], audio: ['audio/flac'] };
  const declare = (patch: Record<string, unknown>) => ({
    ...seed,
    paramSpec: {
      ...seed.paramSpec,
      parameters: { ...seed.paramSpec.parameters!, allowedInputMedia: formats, ...patch },
    },
  });
  expect(validateModelRouteEntry(declare({})).paramSpec).toMatchObject({
    parameters: { allowedInputMedia: formats },
  });
  for (const patch of [
    { allowedInputMedia: { ...formats, extra: [] } },
    { allowedInputMedia: { image: formats.image, audio: formats.audio } },
    { allowedInputMedia: { ...formats, image: ['image/svg+xml'] } },
    { allowedInputMedia: { ...formats, video: ['audio/wav'] } },
    { allowedInputMedia: { ...formats, audio: ['audio/x-wav'] } },
    { allowedInputMedia: { ...formats, audio: ['audio/wav', 'audio/wav'] } },
    { allowedInputMedia: { ...formats, image: [] } },
    { allowedInputMedia: { ...formats, video: [] } },
    { allowedInputMedia: { ...formats, audio: [] } },
    { maxImages: 0 },
    { maxVideos: 0 },
    { maxAudios: 0 },
  ]) {
    const declared = declare(patch);
    expect(() => validateRouteImportPayload(declared)).toThrow('ROUTE_INVALID');
    expect(resolveVideoRoute(storedRoute(declared))).toBeUndefined();
  }
});

it.each([
  { maxImages: 0, maxInputs: 2, referenceAudioRequiresVisual: true, valid: false },
  { maxImages: 1, maxInputs: 1, referenceAudioRequiresVisual: true, valid: false },
  { maxImages: 1, maxInputs: 2, referenceAudioRequiresVisual: true, valid: true },
  { maxImages: 0, maxInputs: 1, referenceAudioRequiresVisual: false, valid: true },
])(
  'checks Wan full mode with $maxImages images, one audio, $maxInputs inputs and requiresVisual=$referenceAudioRequiresVisual',
  ({ maxImages, maxInputs, referenceAudioRequiresVisual, valid }) => {
    const seed = mediaTemplateSeeds.find(
      (item) => item.template_key === 'video-wanxiang-3',
    )!.route_template;
    const wan = validateVideoRouteConfig({ ...seed, editPath: null })!;
    const limits = { maxImages, maxVideos: 0, maxAudios: 1, maxInputs };
    const parameters = {
      ...wan.paramSpec.parameters!,
      ...limits,
      referenceAudioRequiresVisual,
      allowedInputMedia: legacyVideoInputs(limits),
    };
    const declaration = {
      ...wan,
      rawModelId: 'wan3.0-video',
      operation: 'video.generate',
      classification: 'video',
      editPath: null,
      paramSpec: { supportedModes: ['full'], parameters },
      sourceKind: 'protocol-reference',
      source: seed.source,
      sourceVersion: seed.sourceVersion,
      enabled: true,
    } as const;
    const parsed = parseLiveVideoRoute(declaration, declaration.rawModelId);
    if (valid) {
      expect(parsed).toMatchObject({ paramSpec: declaration.paramSpec });
      expect(validateModelRouteEntry(declaration).paramSpec).toEqual(declaration.paramSpec);
      expect(resolveVideoRoute(storedRoute(declaration))?.route.paramSpec).toEqual(
        declaration.paramSpec,
      );
    } else {
      expect(parsed).toContain('万相参考音频');
      expect(() => validateModelRouteEntry(declaration)).toThrow('ROUTE_INVALID');
      expect(resolveVideoRoute(storedRoute(declaration))).toBeUndefined();
    }
  },
);

it('retains pre-migration frozen video commands but rejects their reuse as live routes', () => {
  const seed = legacyVideoRouteEntries(['doubao-seedance-2-0'])[0]!;
  const parameters = { ...seed.paramSpec.parameters! };
  delete parameters.allowedInputMedia;
  const frozen = { ...seed, paramSpec: { ...seed.paramSpec, parameters } };
  const config = validateVideoRouteConfig({
    ...frozen,
    editPath: null,
    requestDefaults: {},
    outputSpec: {},
  });
  expect(config).toBeDefined();
  expect(validateLiveVideoRoute(config!, seed.rawModelId)).toBe(false);
  expect(() => validateModelRouteEntry(frozen)).toThrow('ROUTE_INVALID');
  expect(resolveVideoRoute(storedRoute(frozen))).toBeUndefined();
});

it.each([
  ['doubao-seedance-1.5-pro', 'full'],
  ['vega-1.5-pro', 'last_frame'],
  ['doubao-seedance-2-0', 'reference_subjects'],
  ['video-kling-v3', 'video_ref'],
  ['video-kling-v3-omni', 'full'],
  ['kling-v2-5-turbo', 'start_end'],
  ['video-vidu-q2', 'first_frame'],
  ['video-vidu-q2', 'start_end'],
  ['video-viduq3-pro', 'full'],
  ['video-viduq3-pro', 'last_frame'],
  ['video-viduq3-pro', 'reference_subjects'],
  ['veo-3.1', 'video_ref'],
  ['happyhorse-1.0-i2v', 'reference_subjects'],
  ['happyhorse-1.1-r2v', 'video_edit'],
] as const)(
  'rejects %s declarations that include %s at import and live resolution',
  (model, mode) => {
    const seed = legacyVideoRouteEntries([model])[0]!;
    const declared = {
      ...seed,
      paramSpec: { ...seed.paramSpec, supportedModes: [...seed.paramSpec.supportedModes, mode] },
    };
    expect(() => validateRouteImportPayload({ routes: [declared] })).toThrow('ROUTE_INVALID');
    expect(resolveVideoRoute(storedRoute(declared))).toBeUndefined();
  },
);

it('allows a sourced dynamic Vidu model and binds Kling video_ref to exact Omni', () => {
  const dynamic = {
    ...legacyVideoRouteEntries(['video-vidu-q2'])[0]!,
    rawModelId: 'video-vidu-fixture_new-subject-model:v2.1',
  };
  expect(validateModelRouteEntry(dynamic).paramSpec.supportedModes).toEqual([
    'text_to_video',
    'reference_subjects',
  ]);
  expect(resolveVideoRoute(storedRoute(dynamic))?.route.paramSpec.supportedModes).toEqual([
    'text_to_video',
    'reference_subjects',
  ]);

  const omniAlias = {
    ...legacyVideoRouteEntries(['video-kling-v3-omni'])[0]!,
    rawModelId: 'video-kling-v3-omni-fixture-alias',
  };
  expect(() => validateModelRouteEntry(omniAlias)).toThrow('ROUTE_INVALID');
  expect(resolveVideoRoute(storedRoute(omniAlias))).toBeUndefined();
});

it.each(['video-vidu/fixture', 'video-vidu fixture', 'video-vidu-测试'])(
  'rejects an unconstructible video model ID at import and live resolution: %s',
  (rawModelId) => {
    const declared = { ...legacyVideoRouteEntries(['video-vidu-q2'])[0]!, rawModelId };
    expect.soft(() => validateRouteImportPayload(declared)).toThrow('ROUTE_INVALID');
    expect(resolveVideoRoute(storedRoute(declared))).toBeUndefined();
  },
);

it.each([
  ['video-vidu-q2', { resolutions: ['720p'] }],
  ['video-vidu-q2', { resolutions: ['720p'], requiresResolution: true }],
  ['video-vidu-q2', { watermark: true }],
  ['video-vidu-q2', { offPeak: true }],
  ['video-vidu-q2', { audioSettings: ['origin'] }],
  ['kling-v2-5-turbo', { generateAudio: true }],
  ['kling-v2-5-turbo', { watermark: true }],
  ['kling-v2-5-turbo', { audioSettings: ['origin'] }],
])('rejects %s live capabilities without corresponding wire fields: %j', (model, parameters) => {
  const seed = legacyVideoRouteEntries([model])[0]!;
  const declared = {
    ...seed,
    paramSpec: { ...seed.paramSpec, parameters: { ...seed.paramSpec.parameters!, ...parameters } },
  };
  expect.soft(() => validateRouteImportPayload(declared)).toThrow('ROUTE_INVALID');
  expect(resolveVideoRoute(storedRoute(declared))).toBeUndefined();
});

it.each([
  ['video-kling-v3-omni', 'video_ref', { maxAudios: 1 }],
  ['video-kling-v3-omni', 'video_ref', { maxVideos: 2 }],
  ['video-kling-v3-omni', 'video_ref', { maxVideos: 0 }],
  ['happyhorse-1.0-video-edit', 'video_edit', { maxAudios: 1 }],
] as const)(
  'rejects %s %s media limits %j at import and live resolution',
  (model, _mode, limits) => {
    const seed = legacyVideoRouteEntries([model])[0]!;
    const parameters = { ...seed.paramSpec.parameters!, ...limits };
    const declared = {
      ...seed,
      paramSpec: {
        ...seed.paramSpec,
        parameters: {
          ...parameters,
          allowedInputMedia: {
            image: ['image/png'],
            video: parameters.maxVideos ? ['video/mp4'] : [],
            audio: parameters.maxAudios ? ['audio/wav'] : [],
          },
        },
      },
    };
    expect(
      validateVideoRouteConfig({
        ...declared,
        editPath: null,
        requestDefaults: {},
        outputSpec: {},
      }),
    ).toBeDefined();
    expect(() => validateRouteImportPayload(declared)).toThrow('ROUTE_INVALID');
    expect(resolveVideoRoute(storedRoute(declared))).toBeUndefined();
  },
);

it.each(['video-kling-v3-omni', 'happyhorse-1.0-video-edit'])(
  'keeps incomplete %s declarations visible and pending',
  (model) => {
    const seed = legacyVideoRouteEntries([model])[0]!;
    const legacy = { ...seed, paramSpec: { supportedModes: seed.paramSpec.supportedModes } };
    const resolved = resolveVideoRoute(storedRoute(legacy));
    expect(resolved?.route.paramSpec.supportedModes).toEqual(seed.paramSpec.supportedModes);
    expect(videoRouteRuntimeAvailable(resolved!.route)).toBe(false);
  },
);

it('keeps incomplete V1 declarations visible but rejects their execution parameters', () => {
  const complete = route('doubao-seedance-1.5-pro');
  const legacy = { ...complete, paramSpec: { supportedModes: complete.paramSpec.supportedModes } };
  expect(diagnoseVideoParameters(input(), legacy)).toBe('当前模型不支持所选视频生成模式');
  expect(videoRouteRuntimeAvailable(legacy)).toBe(false);
  expect(videoCapabilityModes(legacy, false)).toEqual(
    legacy.paramSpec.supportedModes.map((mode) => ({ mode, supported: false })),
  );
  expect(videoRouteRuntimeAvailable(complete)).toBe(true);
  expect(videoRouteRuntimeAvailable(route('veo-3.1'))).toBe(false);
});

it('rejects unknown or malformed route constraints and arbitrary upstream paths', () => {
  const complete = route('doubao-seedance-1.5-pro');
  const base = { ...complete, editPath: null };
  for (const patch of [
    { submitPath: 'https://attacker.test/tasks' },
    { queryPathTemplate: '/volc/api/v3/contents/generations/tasks/{unknown}' },
    {
      paramSpec: {
        ...complete.paramSpec,
        parameters: { ...complete.paramSpec.parameters, maxInputs: 100 },
      },
    },
    {
      paramSpec: {
        ...complete.paramSpec,
        parameters: { ...complete.paramSpec.parameters, generateAudio: 'yes' },
      },
    },
    {
      paramSpec: {
        ...complete.paramSpec,
        parameters: { ...complete.paramSpec.parameters, durations: [0, 5] },
      },
    },
    {
      paramSpec: {
        ...complete.paramSpec,
        parameters: { ...complete.paramSpec.parameters, endpoint: '/other' },
      },
    },
  ])
    expect(validateVideoRouteConfig({ ...base, ...patch })).toBeUndefined();
});

it('retains Kling 2.5 Turbo restrictions on tail frames and native sound', () => {
  const turbo = route('kling-v2-5-turbo');
  expect(
    diagnoseVideoParameters(input({ durationSeconds: 5, resolution: '720p' }), turbo),
  ).toBeNull();
  for (const [patch, reason] of [
    [{ mode: 'start_end' }, '当前模型不支持所选视频生成模式'],
    [{ generateAudio: true }, '当前模型不支持生成音频'],
    [{ generateAudio: false }, '当前模型不支持生成音频'],
    [{ durationSeconds: 6 }, '当前模型不支持 6 秒时长（可选：5、10 秒）'],
    [{ watermark: false }, '当前模型不支持自定义水印开关'],
    [{ multiShot: false }, ''],
    [{ resolution: '4k' }, '当前模型不支持清晰度 4k（可选：720p、1080p）'],
    [{ ratio: '4:3' }, '当前模型不支持画面比例 4:3（可选：16:9、9:16、1:1）'],
  ] as const)
    expect(diagnoseVideoParameters(input(patch), turbo)).toBe(reason);
  expect(
    diagnoseVideoParameters(
      input({ generateAudio: false, durationSeconds: 6 }),
      route('video-kling-v3'),
    ),
  ).toBeNull();
});

it('keeps Vidu Q2 text and named subjects distinct from Q3 frame modes', () => {
  const q2 = route('video-vidu-q2');
  const subjects = [{ name: 'boat', images: [{ assetId: 'image-a' }] }];
  expect(
    diagnoseVideoParameters(input({ durationSeconds: 4, generateAudio: true }), q2),
  ).toBeNull();
  expect(
    diagnoseVideoParameters(
      input({ mode: 'reference_subjects', subjects, prompt: '[@boat] sails.', durationSeconds: 8 }),
      q2,
    ),
  ).toBeNull();
  expect(diagnoseVideoParameters(input({ mode: 'reference_subjects', subjects }), q2)).toBe(
    '提示词中缺少主体引用标记（[@boat]）',
  );
  for (const [patch, reason] of [
    [{ resolution: '720p' }, '当前模型不支持自定义清晰度'],
    [{ watermark: false }, '当前模型不支持自定义水印开关'],
    [{ offPeak: false }, '当前模型不支持错峰模式'],
    [{ mode: 'first_frame' }, '当前模型不支持所选视频生成模式'],
    [{ durationSeconds: 5 }, '当前模型不支持 5 秒时长（可选：4、8 秒）'],
  ] as const)
    expect(diagnoseVideoParameters(input(patch), q2)).toBe(reason);
  const q3 = route('video-viduq3-pro');
  expect(
    diagnoseVideoParameters(input({ offPeak: true, generateAudio: true, durationSeconds: 1 }), q3),
  ).toBeNull();
  expect(diagnoseVideoParameters(input({ offPeak: true, generateAudio: false }), q3)).toBe(
    '开启错峰模式时需同时开启音频生成',
  );
  expect(diagnoseVideoParameters(input({ mode: 'reference_subjects', subjects }), q3)).toBe(
    '当前模型不支持所选视频生成模式',
  );
});

it('identifies excess subject slots and oversized individual subject image sets', () => {
  const q2 = route('video-vidu-q2');
  const image = { assetId: 'image-a' };
  const subjects = Array.from({ length: 8 }, (_, index) => ({
    name: String(index),
    images: [image],
  }));
  expect(diagnoseVideoParameters(input({ mode: 'reference_subjects', subjects }), q2)).toBe(
    '主体数量超出当前模型上限（最多 7 个）',
  );
  expect(
    diagnoseVideoParameters(
      input({
        mode: 'reference_subjects',
        subjects: [{ name: '主角', images: [image, image, image, image] }],
      }),
      q2,
    ),
  ).toBe('单个主体参考图数量超出上限（最多 3 张）');
});

it('counts missing Vidu markers against the private prompt limit and leaves other drivers unchanged', () => {
  const routeQ2 = route('video-vidu-q2');
  const parameters = input({
    mode: 'reference_subjects',
    subjects: [
      { name: '船', images: [{ assetId: 'image-a' }] },
      { name: '领队🐎', images: [{ assetId: 'image-b' }] },
    ],
  });
  const suffix = '\n[@船]\n[@领队🐎]';
  const prompt = '海'.repeat(
    routeQ2.paramSpec.parameters!.maxPromptCodepoints - [...suffix].length,
  );
  const compiled = videoBusinessParameters(routeQ2, parameters, prompt);
  expect(compiled.prompt).toBe(prompt + suffix);
  expect(videoBusinessParameters(routeQ2, parameters, compiled.prompt)).toEqual(compiled);
  expect(diagnoseVideoParameters(compiled, routeQ2)).toBeNull();
  expect(
    diagnoseVideoParameters(videoBusinessParameters(routeQ2, parameters, prompt + '🌊'), routeQ2),
  ).toBe('视频提示词共 5001 字，超出当前模型 5000 字上限，请精简后重试');
  for (const model of ['veo-3.1', 'happyhorse-1.0-r2v'])
    expect(videoBusinessParameters(route(model), parameters, prompt).prompt).toBe(prompt);
});

it('does not advertise Vidu ratios for modes where validation rejects them', () => {
  const q3 = route('video-viduq3-pro');
  const modes = videoCapabilityModes(q3, true);
  expect(modes.find(({ mode }) => mode === 'text_to_video')?.parameters?.ratios).toContain('16:9');
  expect(modes.find(({ mode }) => mode === 'first_frame')?.parameters).toBeDefined();
  expect(modes.find(({ mode }) => mode === 'first_frame')?.parameters).not.toHaveProperty('ratios');
  expect(
    diagnoseVideoParameters(
      input({ mode: 'first_frame', ratio: '16:9', firstFrame: { assetId: 'image-a' } }),
      q3,
    ),
  ).toBe('当前模型的非文生视频模式不支持自定义画面比例');
});

it('requires Vega resolution and preserves Seedance family duration and media differences', () => {
  const vega = route('vega-1.5-pro');
  expect(diagnoseVideoParameters(input(), vega)).toBe('当前模型需要指定清晰度');
  expect(
    diagnoseVideoParameters(input({ resolution: '720p', durationSeconds: 4 }), vega),
  ).toBeNull();
  expect(diagnoseVideoParameters(input({ resolution: '4k' }), vega)).toBe(
    '当前模型不支持清晰度 4k（可选：480p、720p、1080p）',
  );
  const mixed = input({ mode: 'full', references: [{ assetId: 'audio-a', mediaType: 'audio' }] });
  expect(diagnoseVideoParameters(mixed, route('doubao-seedance-2-0'))).toBe(
    '当前模型传入参考音频时，必须同时提供至少 1 张参考图或 1 个参考视频',
  );
  expect(diagnoseVideoParameters(mixed, route('doubao-seedance-2-5-260628'))).toBeNull();
  expect(
    diagnoseVideoParameters(input({ durationSeconds: 30 }), route('doubao-seedance-2-5-260628')),
  ).toBeNull();
  expect(
    diagnoseVideoParameters(input({ durationSeconds: 30 }), route('doubao-seedance-2-0')),
  ).toBe('当前模型不支持 30 秒时长（可选：4、5、6、7、8、9、10、11、12、13、14、15 秒）');
  expect(
    diagnoseVideoParameters(
      input({
        mode: 'full',
        references: [{ assetId: 'image-a', mediaType: 'image', role: 'system' }],
      }),
      route('doubao-seedance-2-0'),
    ),
  ).toBe('');
});

it('checks total and per-type media limits without dropping repeated positions', () => {
  const mixed = route('doubao-seedance-2-0');
  const references = Array.from({ length: 10 }, () => ({
    assetId: 'same-image',
    mediaType: 'image' as const,
  }));
  expect(diagnoseVideoParameters(input({ mode: 'full', references }), mixed)).toBe(
    '参考图片数量（10）超出当前模型上限（最多 9）',
  );
  expect(
    diagnoseVideoParameters(input({ mode: 'full', references: references.slice(0, 9) }), mixed),
  ).toBeNull();
  expect(diagnoseVideoParameters(input({ prompt: '😀'.repeat(3001) }), mixed)).toBe(
    '视频提示词共 3001 字，超出当前模型 3000 字上限，请精简后重试',
  );
});

it('distinguishes audio, video, total and reference-specific duration limits', () => {
  const model = route('doubao-seedance-2-0');
  const parameters = model.paramSpec.parameters!;
  const limits = {
    ...model,
    paramSpec: {
      ...model.paramSpec,
      parameters: { ...parameters, maxInputs: 9, referenceDurations: [4, 8] },
    },
  };
  const audio = { assetId: 'audio', mediaType: 'audio' as const };
  const video = { assetId: 'video', mediaType: 'video' as const };
  const images = Array.from({ length: 9 }, () => ({ assetId: 'image' }));
  for (const [references, reason] of [
    [[video, video, video, video], '参考视频数量（4）超出当前模型上限（最多 3）'],
    [[audio, audio, audio, audio], '参考音频数量（4）超出当前模型上限（最多 3）'],
    [[...images, audio], '参考素材数量（10）超出当前模型上限（最多 9）'],
    [[audio, video], '传入参考素材时，当前模型仅支持 4、8 秒时长'],
  ] as const)
    expect(
      diagnoseVideoParameters(
        input({ mode: 'full', references: [...references], durationSeconds: 5 }),
        limits,
      ),
    ).toBe(reason);
});

it.each([
  ['happyhorse-1.1-t2v', input({ prompt: '海🌊' })],
  [
    'happyhorse-1.0-i2v',
    input({ mode: 'first_frame', prompt: '海🌊', firstFrame: { assetId: 'image-a' } }),
  ],
  [
    'happyhorse-1.0-video-edit',
    input({
      mode: 'video_edit',
      prompt: '海🌊',
      references: [{ assetId: 'video-a', mediaType: 'video' }],
    }),
  ],
  [
    'video-vidu-q2',
    input({
      mode: 'reference_subjects',
      prompt: '[@领队🐎] 看向海🌊',
      subjects: [{ name: '领队🐎', images: [{ assetId: 'image-a' }] }],
    }),
  ],
] as const)(
  'keeps the caller prompt limit for %s outside HappyHorse reference subjects',
  (model, request) => {
    const base = route(model);
    const current = {
      ...base,
      paramSpec: {
        ...base.paramSpec,
        parameters: {
          ...base.paramSpec.parameters!,
          maxPromptCodepoints: [...request.prompt].length,
        },
      },
    };
    expect(diagnoseVideoParameters(request, current)).toBeNull();
    expect(diagnoseVideoParameters({ ...request, prompt: request.prompt + '潮' }, current)).toBe(
      `视频提示词共 ${[...request.prompt].length + 1} 字，超出当前模型 ${[...request.prompt].length} 字上限，请精简后重试`,
    );
  },
);

it('restricts Veo to eight seconds and HappyHorse editing to its own parameters', () => {
  expect(
    diagnoseVideoParameters(input({ durationSeconds: 8, resolution: '1080p' }), route('veo-3.1')),
  ).toBeNull();
  expect(diagnoseVideoParameters(input({ durationSeconds: 4 }), route('veo-3.1'))).toBe(
    '当前模型不支持 4 秒时长（可选：8 秒）',
  );
  expect(diagnoseVideoParameters(input({ generateAudio: true }), route('veo-3.1'))).toBe(
    '当前模型不支持生成音频',
  );
  const edit = route('happyhorse-1.0-video-edit');
  const request = input({
    mode: 'video_edit',
    references: [{ assetId: 'video-a', mediaType: 'video' }],
    audioSetting: 'origin',
  });
  expect(diagnoseVideoParameters(request, edit)).toBeNull();
  expect(diagnoseVideoParameters({ ...request, durationSeconds: 5 }, edit)).toBe(
    '当前模型不支持自定义时长',
  );
  expect(diagnoseVideoParameters({ ...request, ratio: '16:9' }, edit)).toBe(
    '当前模型不支持自定义画面比例',
  );
  expect(diagnoseVideoParameters({ ...request, audioSetting: 'invented' }, edit)).toBe(
    '当前模型不支持所选音频设置',
  );
});

it.each([
  [
    'doubao-seedance-2.0',
    { maxAudios: 3, maxInputs: 15, requiresVisual: true, maxTotalDurationMs: 15_000 },
  ],
  ['doubao-seedance-2-5-260628', { maxAudios: 10, maxInputs: 16, requiresVisual: false }],
] as const)(
  'projects reference audio limits only for supported %s full mode, outside the catalog',
  (modelId, limits) => {
    const ark = route(modelId);
    const modes = videoCapabilityModes(ark, true, modelId);
    expect(
      modes.find(({ mode }) => mode === 'full')?.parameters.referenceAudioLimits,
    ).toStrictEqual({
      ...limits,
      minDurationMs: 2000,
      maxDurationMs: 15_000,
      contentTypes: ['audio/mpeg', 'audio/wav'],
    });
    for (const entry of [
      ...modes.filter(({ mode }) => mode !== 'full'),
      ...videoCapabilityModes(ark, false, modelId),
    ])
      expect(entry.parameters).not.toHaveProperty('referenceAudioLimits');
    expect(videoCapabilityModes(ark, true)).toStrictEqual(
      ark.paramSpec.supportedModes.map((mode) => ({
        mode,
        supported: true,
        parameters: ark.paramSpec.parameters,
      })),
    );
  },
);

it('projects certified video only for Seedance full with a positive video and total input budget', () => {
  const seed = 'doubao-seedance-2-0';
  const resolved = resolveVideoRoute(storedRoute(legacyVideoRouteEntries([seed])[0]!));
  const route = resolved!.route;
  const forLimits = (maxVideos: number, maxImages: number, maxInputs: number) => ({
    ...route,
    paramSpec: {
      ...route.paramSpec,
      parameters: { ...route.paramSpec.parameters!, maxVideos, maxImages, maxInputs },
    },
  });
  expect(videoBusinessCapabilities(forLimits(1, 0, 1), seed, 'full')).toMatchObject({
    certifiedVideos: true,
    certifiedImages: false,
  });
  expect(videoBusinessCapabilities(forLimits(0, 1, 1), seed, 'full')).toMatchObject({
    certifiedVideos: false,
    certifiedImages: true,
  });
  expect(videoBusinessCapabilities(forLimits(1, 1, 0), seed, 'full').certifiedVideos).toBe(false);
  expect(videoBusinessCapabilities(route, 'vega-1.0-pro', 'full').certifiedVideos).toBe(false);
  expect(videoBusinessCapabilities(route, seed, 'first_frame').certifiedVideos).toBe(false);
  expect(videoCapabilityModes(route, true, seed)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        mode: 'full',
        parameters: expect.objectContaining({ certifiedVideos: true }),
      }),
      expect.objectContaining({
        mode: 'text_to_video',
        parameters: expect.objectContaining({ certifiedVideos: false }),
      }),
    ]),
  );
  expect(videoCapabilityModes(route, false, seed)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        mode: 'full',
        supported: false,
        parameters: expect.objectContaining({ certifiedVideos: false }),
      }),
    ]),
  );
});

it.each([
  'doubao-seedance-2-5-flash-261115',
  'doubao-seedance-2-6-261215',
  'doubao-seedance-2-6-flash-261215',
])('keeps Seedance v25+ reference media enabled without the v2 duration cap for %s', (model) => {
  const seed = 'doubao-seedance-2-5-260628';
  const ark = route(seed);
  const capabilities = videoBusinessCapabilities(ark, model, 'full');
  expect(capabilities).toMatchObject({ certifiedImages: true, certifiedVideos: true });
  expect(capabilities.referenceAudioLimits).not.toHaveProperty('maxTotalDurationMs');
});

it('only applies upscale admission to the two known video upscale scenes', () => {
  const hd = 'video.smart_upscale_1080p';
  expect(upscaleTarget(hd)).toBe('1080p');
  expect(upscaleTarget('video.smart_upscale_4k')).toBe('4k');
  const scene = findDynamicSceneDefinition(hd)!;
  const id = 'happyhorse-1.0-t2v';
  const routes = [storedRoute(legacyVideoRouteEntries([id])[0]!)];
  const model = { raw_model_id: id, model_key: id, priority: 0, routes };
  const binding = { scene_key: hd, enabled: true, revision: 1, models: [model] };
  expect(readySceneBindingModels(binding, scene, true)).toBe('SCENE_MODEL_CAPABILITY_MISMATCH');
  for (const sceneKey of ['video.text_to_video', 'video.smart_upscale_8k']) {
    expect(upscaleTarget(sceneKey)).toBeUndefined();
    expect(
      readySceneBindingModels({ ...binding, scene_key: sceneKey }, { ...scene, sceneKey }, true),
    ).toMatchObject([{ model }]);
  }
});

it('requires video editing and native audio on a subtitle-removal route, independently of upscale size', () => {
  const key = 'video.subtitle_remove';
  const edit = route('happyhorse-1.0-video-edit');
  const plan = (patch: Partial<NonNullable<VideoRouteConfig['paramSpec']['parameters']>>) =>
    planVideoSceneRoute(
      {
        ...edit,
        paramSpec: { ...edit.paramSpec, parameters: { ...edit.paramSpec.parameters!, ...patch } },
      },
      key,
    );
  expect(plan({ resolutions: ['720p'], ratios: ['16:9'], durations: [5] })).toEqual({
    mode: 'video_edit',
    resolution: '720p',
    preserveAudioNatively: true,
    needsRatio: false,
    needsDuration: false,
  });
  expect(plan({ resolutions: [], requiresResolution: false })).toMatchObject({
    mode: 'video_edit',
    resolution: undefined,
  });
  for (const patch of [
    { resolutions: [], requiresResolution: true },
    { audioSettings: ['auto'] },
    { maxVideos: 0 },
    { maxInputs: 0 },
  ])
    expect(plan(patch)).toBeUndefined();
  expect(planVideoSceneRoute({ ...edit, driver: 'wanxiang-videos' }, key)).toBeUndefined();
  expect(
    planVideoSceneRoute(
      { ...edit, paramSpec: { ...edit.paramSpec, supportedModes: ['video_ref'] } },
      key,
    ),
  ).toBeUndefined();
});

it('requires a selectable format whenever an upscale route declares ratios or durations', () => {
  const base = route('doubao-seedance-2-0-fast');
  const plan = (patch: Partial<NonNullable<VideoRouteConfig['paramSpec']['parameters']>>) =>
    planUpscaleRoute(
      {
        ...base,
        paramSpec: {
          ...base.paramSpec,
          parameters: { ...base.paramSpec.parameters!, ...patch },
        },
      },
      '1080p',
    );
  expect(plan({ durations: [-1, 0, 2.5] })).toBeUndefined();
  expect(plan({ durations: [-1, 4, 8], referenceDurations: [-1, 7] })).toBeUndefined();
  expect(
    plan({ durations: [-1, 4, 8], referenceDurations: [8], ratios: ['auto', 'adaptive'] }),
  ).toMatchObject({ needsDuration: true, needsRatio: true });
  expect(plan({ durations: [], ratios: [] })).toMatchObject({
    needsDuration: false,
    needsRatio: false,
  });
  for (const ratio of [
    'auto',
    '1:2:3',
    '16:9:',
    '0:9',
    '-1:1',
    '1:-1',
    '1:0',
    '1:',
    'Infinity:1',
  ]) {
    expect(plan({ ratios: [ratio] }), ratio).toBeUndefined();
    expect(() => selectUpscaleFormat([ratio], undefined, 1280, 720, 4)).toThrow(
      'VIDEO_INPUT_INVALID',
    );
  }
  const ratios = ['-16:-9', '16:9:1', '4:3'];
  expect(plan({ ratios })).toMatchObject({ needsRatio: true });
  expect(selectUpscaleFormat(ratios, undefined, 1280, 720, 4)).toEqual({ ratio: '4:3' });
});

it('plans both upscale targets solely from the declared modes, resolution and input capacity', () => {
  const edit = route('happyhorse-1.0-video-edit');
  const reference = route('doubao-seedance-2-0-fast');
  expect(planUpscaleRoute(edit, '1080p')).toEqual({
    mode: 'video_edit',
    resolution: '1080p',
    preserveAudioNatively: true,
    needsRatio: false,
    needsDuration: false,
  });
  expect(planUpscaleRoute(edit, '4k')).toBeUndefined();
  for (const target of ['1080p', '4k'] as const) {
    const parameters = { ...reference.paramSpec.parameters!, resolutions: [target.toUpperCase()] };
    const model = { ...reference, paramSpec: { ...reference.paramSpec, parameters } };
    expect(planUpscaleRoute(model, target)).toEqual({
      mode: 'video_ref',
      resolution: target.toUpperCase(),
      preserveAudioNatively: false,
      needsRatio: true,
      needsDuration: true,
    });
    for (const patch of [{ resolutions: ['720p'] }, { maxVideos: 0 }, { maxInputs: 0 }])
      expect(
        planUpscaleRoute(
          {
            ...model,
            paramSpec: { ...model.paramSpec, parameters: { ...parameters, ...patch } },
          },
          target,
        ),
      ).toBeUndefined();
    expect(
      planUpscaleRoute(
        {
          ...model,
          paramSpec: { supportedModes: ['text_to_video'], parameters },
        },
        target,
      ),
    ).toBeUndefined();
    expect(
      planUpscaleRoute(
        {
          ...model,
          paramSpec: { supportedModes: ['video_edit'] },
        },
        target,
      ),
    ).toBeUndefined();
    expect(
      planUpscaleRoute(
        {
          ...edit,
          paramSpec: {
            supportedModes: ['video_ref', 'video_edit'],
            parameters: { ...parameters, ratios: [], generateAudio: false, durations: [16] },
          },
        },
        target,
      ),
    ).toEqual({
      mode: 'video_edit',
      resolution: target.toUpperCase(),
      preserveAudioNatively: false,
      needsRatio: false,
      needsDuration: true,
    });
    expect(
      planUpscaleRoute(
        {
          ...reference,
          paramSpec: {
            supportedModes: ['video_ref'],
            parameters: { ...parameters, durations: [], audioSettings: ['origin'] },
          },
        },
        target,
      ),
    ).toEqual({
      mode: 'video_ref',
      resolution: target.toUpperCase(),
      preserveAudioNatively: true,
      needsRatio: true,
      needsDuration: false,
    });
  }
});

it('selects optional format fields independently and applies slack only to the last legal slot', () => {
  expect(selectUpscaleFormat(['16:9', 'adaptive', '9:16'], undefined, 720, 1280, 37)).toEqual({
    ratio: 'adaptive',
  });
  expect(selectUpscaleFormat(['16:9', '9:16', '1:1'], undefined, 740, 1280, 2)).toEqual({
    ratio: '9:16',
  });
  expect(selectUpscaleFormat(undefined, [20, 17], 1280, 720, 16)).toEqual({ durationSeconds: 17 });
  expect(selectUpscaleFormat(undefined, undefined, 1280, 720, 33)).toEqual({});
  expect(() => selectUpscaleFormat(['auto'], undefined, 1280, 720, 12)).toThrow(
    'VIDEO_INPUT_INVALID',
  );
  expect(selectUpscaleDuration([-1, 0, 4.5, 20, 16], 4.2)).toBe(16);
  expect(selectUpscaleDuration([4, 16, 20], 16.004, [4, 16])).toBe(16);
  expect(selectUpscaleDuration([4, 16, 20], 16.004)).toBe(20);
  expect(selectUpscaleDuration([4, 16, 20], 16.011, [4, 16])).toBeUndefined();
  expect(selectUpscaleDuration([4, 16], 1, [5])).toBeUndefined();
});
