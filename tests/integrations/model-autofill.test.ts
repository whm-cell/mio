import { expect, it, vi } from 'vitest';
import { fetchInputFormats, readDocumentSuggestion } from '../../src/integrations/input-formats.ts';
import { fetchModelSpecs } from '../../src/integrations/onelink/model-specs.ts';
import { fetchModelAutofill } from '../../src/integrations/model-autofill.ts';
import { ONELINK_ORIGIN } from '../../src/integrations/onelink/models.ts';
import type { ModelTransport } from '../../src/integrations/onelink/models.ts';
import type { PlatformRouteRecord } from '../../src/providers/contracts.ts';

const ONELINK_DETAIL = ONELINK_ORIGIN + '/api/v1/models/';
const ONELINK_LIST = ONELINK_ORIGIN + '/api/v1/models?listRequest.getAll=true';
const OPENAI_CHAT_DOC = 'https://developers.openai.com/api/docs/guides/images-vision?api-mode=chat';
const OPENAI_IMAGE_DOC =
  'https://developers.openai.com/api/reference/python/resources/images/methods/edit';
const ARK_VIDEO_DOC = 'https://docs.volcengine.com/docs/zh/ark/create-video-generation-task-api.md';
const arkDraft = {
  vendor: 'volcengine',
  driver: 'volcengine-ark-videos',
  submitPath: '/tasks',
  videoMediaKinds: ['image'] as const,
};

const ARK_VIDEO_PAGE = `**Doubao-Seedance-2.5 系列new**

* **Seedance-2.5**：参考图片 0–30 张、参考视频 0–10 个、参考音频 0–10 段。
* **Seedance-2.5-flash**：参考图片 0–10 张、参考视频 0–5 个、参考音频 0–5 段。

**Doubao-Seedance-2.0 系列**

* **全模态参考生视频**：输入参考图片（0\\-9 张）+ 参考视频（0\\-3 个）+ 参考音频（0\\-3 个）。

传入单张图片要求
格式：jpeg、png、webp、bmp、tiff、gif；Seedance\\-2.0 系列及以上模型版本额外支持 heic、heif。
传入单个视频要求
视频格式：mp4、mov；
传入单段音频要求
格式：wav、mp3`;

function routeRecord(
  rawModelId: string,
  operation: PlatformRouteRecord['operation'],
  patch: Partial<PlatformRouteRecord>,
): PlatformRouteRecord {
  return {
    provider_type: 'onelink',
    raw_model_id: rawModelId,
    operation,
    vendor: 'openai',
    driver: 'openai-chat',
    classification: 'chat',
    submit_path: '/v1/chat/completions',
    edit_path: null,
    query_path_template: null,
    param_spec: {},
    request_defaults: {},
    output_spec: {},
    capability_metadata: { inputModalities: ['text', 'image'] },
    source_kind: 'protocol-reference',
    source: 'fixture',
    source_version: '2026-01-01',
    declaration_version: 1,
    enabled: true,
    ...patch,
  };
}

function onelinkDetail(rawModelId: string, data: Record<string, unknown>) {
  return Response.json({ code: 0, data: { modelId: rawModelId, resources: [], ...data } });
}

function transportFor(
  pages: Record<string, string>,
  details: Record<string, Record<string, unknown>>,
): ModelTransport {
  return vi.fn<ModelTransport>(async (url) => {
    if (url.startsWith(ONELINK_DETAIL)) {
      const id = decodeURIComponent(url.slice(ONELINK_DETAIL.length));
      const data = details[id];
      if (!data) return Response.json({ code: 50301, data: null });
      return onelinkDetail(id, data);
    }
    if (url === ONELINK_LIST) return Response.json({ code: 0, data: { models: [] } });
    const page = pages[url];
    if (!page) return new Response('missing', { status: 404 });
    return new Response(page, { headers: { 'content-type': 'text/markdown' } });
  });
}

it('prefers OneLink declarations and falls back to the official document', async () => {
  const transport = transportFor(
    {
      [OPENAI_CHAT_DOC]:
        '| File types | PNG (.png), JPEG (.jpg or .jpeg), WEBP (.webp), and non-animated GIF (.gif) |',
      [OPENAI_IMAGE_DOC]:
        'Supply up to 16 input images. Each must be a PNG, WebP, or JPEG file smaller than 50 MB.',
    },
    {
      'gpt-4o': {
        inputMethods: ['text', 'image'],
        featureReasoning: true,
        contextWindow: 128,
        contextWindowUnit: 'k',
        maxOutputTokens: 16,
        maxOutputTokensUnit: 'k',
        resources: [
          {
            status: 1,
            supportsImageRecognition: true,
            contextWindow: 128,
            contextWindowUnit: 'k',
            maxOutputTokens: 16,
            maxOutputTokensUnit: 'k',
          },
        ],
      },
    },
  );
  const rows = [
    routeRecord('gpt-4o', 'chat', {}),
    routeRecord('gpt-4o', 'image.generate', {
      driver: 'openai-images',
      classification: 'image',
      submit_path: '/v1/images/generations',
      param_spec: { allowedInputImageTypes: ['image/png'] },
      capability_metadata: {},
    }),
  ];
  const { items } = await fetchModelAutofill(
    [
      { rawModelId: 'gpt-4o', operation: 'chat' },
      { rawModelId: 'gpt-4o', operation: 'image.generate' },
    ],
    rows,
    new AbortController().signal,
    transport,
  );
  const [chat, image] = items;
  expect(chat).toMatchObject({
    status: 'ok',
    fields: {
      contextWindow: 128_000,
      maxOutputTokens: 16_000,
      inputModalities: ['text', 'image'],
      reasoningSupported: true,
      inputFormats: { image: ['image/jpeg', 'image/png', 'image/webp'] },
    },
    onelink: { status: 'ok' },
    officialDocs: { status: 'ok' },
  });
  // One document is read once per target; the same model ID reuses the OneLink detail.
  expect(transport).toHaveBeenCalledTimes(3);
  expect(image).toMatchObject({
    status: 'ok',
    fields: {
      maxReferenceImages: 16,
      inputFormats: { image: ['image/jpeg', 'image/png', 'image/webp'] },
    },
  });
  expect(chat).not.toHaveProperty('sources');
  expect(image).not.toHaveProperty('sources');
  expect(Object.keys(image!.fields).sort()).toEqual(['inputFormats', 'maxReferenceImages']);

  const [batch] = await fetchInputFormats(
    [{ rawModelId: 'gpt-4o', operation: 'image.generate' }],
    rows,
    new AbortController().signal,
    transport,
  );
  expect(batch).toEqual({
    rawModelId: 'gpt-4o',
    operation: 'image.generate',
    status: 'ok',
    suggestedFormats: { image: ['image/jpeg', 'image/png', 'image/webp'], video: [], audio: [] },
    source: 'openai',
    sourceUrl: OPENAI_IMAGE_DOC,
    sourceVersion: expect.stringMatching(/^sha256-/),
    ignoredUpstreamFormats: [],
    warnings: [],
  });
});

it('skips the page when only the model declares text input and channels are silent', async () => {
  const transport = transportFor(
    {},
    {
      'gpt-4o': {
        contextWindow: 200,
        contextWindowUnit: 'k',
        maxOutputTokens: 8,
        maxOutputTokensUnit: 'k',
        inputMethods: ['text'],
        resources: [
          {
            status: 1,
            contextWindow: 200,
            contextWindowUnit: 'k',
            maxOutputTokens: 8,
            maxOutputTokensUnit: 'k',
          },
        ],
      },
    },
  );
  const { items } = await fetchModelAutofill(
    [{ rawModelId: 'gpt-4o', operation: 'chat' }],
    [routeRecord('gpt-4o', 'chat', {})],
    new AbortController().signal,
    transport,
  );
  expect(items[0]).toMatchObject({
    status: 'ok',
    fields: { contextWindow: 200_000, maxOutputTokens: 8_000, inputModalities: ['text'] },
    officialDocs: { status: 'skipped', reason: 'VISION_DISABLED_BY_ONELINK' },
  });
  expect(transport).toHaveBeenCalledTimes(1);
  expect(items[0]!.fields).not.toHaveProperty('inputFormats');
  expect(items[0]!.warnings).toContain('VISION_DISABLED_BY_ONELINK');
});

it('reports a failed target when neither source declares anything', async () => {
  const transport = transportFor({}, {});
  const { items } = await fetchModelAutofill(
    [{ rawModelId: 'unknown/model', operation: 'chat' }],
    [routeRecord('unknown/model', 'chat', {})],
    new AbortController().signal,
    transport,
  );
  expect(items[0]).toMatchObject({
    status: 'failed',
    fields: {},
    onelink: { status: 'not_found' },
    officialDocs: { status: 'upstream_unreachable' },
  });
});

it.each([
  ['happyhorse-1.0-t2v', 'happyhorse'],
  ['wan3.0-video', 'wanxiang'],
])(
  'keeps %s resolutions without a document mapping or a separate request',
  async (rawModelId, vendor) => {
    const values = ['1080P', '720p'];
    const resources = [values, [...values].reverse()].map((tokens) => ({
      status: 1,
      priceSetting: { rules: [{ conditions: [{ key: 'resolution', values: tokens }] }] },
    }));
    const transport = transportFor({}, { [rawModelId]: { resources } });
    const draft = {
      vendor,
      driver: vendor + '-videos',
      submitPath: '/' + vendor + '/v1/services/aigc/video-generation/video-synthesis',
    };
    const { items } = await fetchModelAutofill(
      [{ rawModelId, operation: 'video.generate', draft }],
      [],
      new AbortController().signal,
      transport,
    );
    expect(items).toEqual([
      {
        rawModelId,
        operation: 'video.generate',
        status: 'ok',
        fields: { resolutions: ['720p', '1080p'] },
        onelink: { status: 'ok' },
        officialDocs: { status: 'unsupported_vendor', reason: 'DOCUMENT_NOT_SUPPORTED' },
        warnings: [],
      },
    ]);
    expect(vi.mocked(transport).mock.calls.map(([url]) => url)).toEqual([
      ONELINK_DETAIL + rawModelId,
    ]);
  },
);

it('returns Vega quality without reading input docs and omits pricing for a failed detail', async () => {
  const rawModelId = 'vega-1.5-pro';
  const conditions = [{ key: 'quality', values: ['1080P', '480p', '720p'] }];
  const resources = [{ status: 1, priceSetting: { rules: [{ conditions }] } }];
  const transport = transportFor(
    {},
    {
      [rawModelId]: { resources },
      invalid: { resources, inputMethods: 'invalid' },
    },
  );
  const draft = { ...arkDraft, videoMediaKinds: [] };
  const { items } = await fetchModelAutofill(
    [rawModelId, 'invalid'].map((id) => ({ rawModelId: id, operation: 'video.generate', draft })),
    [],
    new AbortController().signal,
    transport,
  );
  expect(items[0]).toMatchObject({
    status: 'ok',
    fields: { resolutions: ['480p', '720p', '1080p'] },
    officialDocs: { status: 'unsupported_vendor', reason: 'NO_MEDIA_INPUT' },
    warnings: [],
  });
  expect(items[1]?.onelink.status).toBe('failed');
  expect(items[1]?.fields).toEqual({});
  expect(transport).toHaveBeenCalledTimes(2);
});

it('keeps disjoint resolutions and their empty intersection exclusive to the video operation', async () => {
  const rawModelId = 'shared';
  const resources = [
    ['4K', '2k', '480p', '1080P'],
    ['720p', '540P', '2000p'],
  ].map((values) => ({
    status: 1,
    priceSetting: { rules: [{ conditions: [{ key: 'quality', values }] }] },
  }));
  const transport = transportFor(
    {},
    { [rawModelId]: { contextWindow: 128, contextWindowUnit: 'k', resources } },
  );
  const operations = ['video.generate', 'chat', 'image.generate', 'audio.clone'] as const;
  const { items } = await fetchModelAutofill(
    operations.map((operation) => ({ rawModelId, operation })),
    [],
    new AbortController().signal,
    transport,
  );
  expect(transport).toHaveBeenCalledTimes(1);
  expect(items[0]).toMatchObject({
    status: 'ok',
    fields: { resolutions: ['480p', '540p', '720p', '1080p', '2000p', '2k', '4k'] },
    commonResolutions: [],
    warnings: ['CHANNEL_RESOLUTIONS_DIVERGED'],
  });
  for (const item of items.slice(1)) {
    expect(item.fields).not.toHaveProperty('resolutions');
    expect(item).not.toHaveProperty('commonResolutions');
    expect(item.warnings).not.toContain('CHANNEL_RESOLUTIONS_DIVERGED');
  }
});

it('drops formats and zeros reference limits for media kinds excluded by OneLink', async () => {
  const transport = transportFor(
    { [ARK_VIDEO_DOC]: ARK_VIDEO_PAGE },
    {
      'doubao-seedance-2-5-260628': { inputMethods: ['text', 'image'] },
    },
  );
  const row = routeRecord('doubao-seedance-2-5-260628', 'video.generate', {
    vendor: 'volcengine',
    driver: 'volcengine-ark-videos',
    classification: 'video',
    submit_path: '/volc/api/v3/contents/generations/tasks',
    capability_metadata: {},
    param_spec: {
      parameters: { maxImages: 4, maxVideos: 1, maxAudios: 1, allowedInputMedia: {} },
    },
  });
  const { items } = await fetchModelAutofill(
    [{ rawModelId: 'doubao-seedance-2-5-260628', operation: 'video.generate' }],
    [row],
    new AbortController().signal,
    transport,
  );
  expect(items[0]!.fields.inputFormats).toEqual({
    image: [
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/gif',
      'image/tiff',
      'image/bmp',
      'image/heic',
      'image/heif',
    ],
    video: [],
    audio: [],
  });
  expect(items[0]!.warnings).toEqual(
    expect.arrayContaining(['ONELINK_REJECTS_VIDEO', 'ONELINK_REJECTS_AUDIO']),
  );
  expect(items[0]!.videoReferences).toEqual({ maxImages: 30, maxVideos: 0, maxAudios: 0 });
  expect(transport).toHaveBeenCalledTimes(2);
  expect(Object.keys(items[0]!.fields)).toEqual(['inputFormats']);
});

it.each([
  ['doubao-seedance-2-5-flash-261115', { maxImages: 10, maxVideos: 5, maxAudios: 5 }],
  ['doubao-seedance-v2-0', { maxImages: 9, maxVideos: 3, maxAudios: 3 }],
  ['seedance-2.0', { maxImages: 9, maxVideos: 3, maxAudios: 3 }],
  ['doubao-seedance-2-0-fast', { maxImages: 9, maxVideos: 3, maxAudios: 3 }],
  ['doubao-seedance-2-5-260628', { maxImages: 30, maxVideos: 10, maxAudios: 10 }],
])('matches %s to its Seedance series reference ceilings', async (rawModelId, expected) => {
  const transport = transportFor(
    { [ARK_VIDEO_DOC]: ARK_VIDEO_PAGE },
    { [rawModelId]: { inputMethods: ['image', 'video', 'audio'] } },
  );
  const row = routeRecord(rawModelId, 'video.generate', {
    vendor: 'volcengine',
    driver: 'volcengine-ark-videos',
    classification: 'video',
    submit_path: '/volc/api/v3/contents/generations/tasks',
    capability_metadata: {},
    param_spec: { parameters: { maxImages: 2, maxVideos: 1, maxAudios: 0 } },
  });
  const { items } = await fetchModelAutofill(
    [{ rawModelId, operation: 'video.generate' }],
    [row],
    new AbortController().signal,
    transport,
  );
  expect(items[0]!.videoReferences).toEqual(expected);
  expect(items[0]!.warnings).toEqual([]);
  expect(items[0]!.fields.inputFormats?.image).toContain('image/heic');
  expect(items[0]!.fields.inputFormats?.audio).toEqual(
    expected.maxImages > 16 ? [] : ['audio/mpeg', 'audio/wav'],
  );
});

it('keeps unconfirmed Seedance limits advisory and only parses formats for existing inputs', async () => {
  const ids = ['seedance-2-0', 'seedance-v2.0', 'seedance-2-0-fast', 'doubao-seedance-2-0'];
  const transport = transportFor(
    { [ARK_VIDEO_DOC]: ARK_VIDEO_PAGE.replace('视频格式：mp4、mov', '视频格式：wmv') },
    {
      [ids[1]!]: { inputMethods: [] },
      [ids[2]!]: { inputMethods: null },
      [ids[3]!]: { inputMethods: 'invalid' },
    },
  );
  const { items } = await fetchModelAutofill(
    ids.map((rawModelId) => ({ rawModelId, operation: 'video.generate', draft: arkDraft })),
    [],
    new AbortController().signal,
    transport,
  );
  expect(items.map(({ onelink }) => onelink.status)).toEqual(['not_found', 'ok', 'ok', 'failed']);
  for (const item of items) {
    expect(item.officialDocs.status).toBe('ok');
    expect(item.videoReferences).toEqual({ maxImages: 9, maxVideos: 3, maxAudios: 3 });
    expect(item.fields.inputFormats?.image).toContain('image/png');
    expect(item.fields.inputFormats?.video).toEqual([]);
    expect(item.fields.inputFormats?.audio).toEqual([]);
    expect(item.warnings).toEqual(['ONELINK_UNCONFIRMED']);
    expect(item).not.toHaveProperty('ignoredFormats');
  }
});

it('does not read documents for denied inputs or an empty route without confirmed Seedance limits', async () => {
  const klingDraft = { ...arkDraft, vendor: 'kling', driver: 'kling-videos' };
  const targets = [
    { rawModelId: 'kling', draft: klingDraft },
    { rawModelId: 'vega-1.5-pro', draft: arkDraft },
    { rawModelId: 'seedance-2-0', draft: arkDraft },
    { rawModelId: 'seedance-2-5', draft: { ...arkDraft, videoMediaKinds: [] as const } },
    { rawModelId: 'vega-empty', draft: { ...arkDraft, videoMediaKinds: [] as const } },
  ];
  const transport = transportFor(
    { [ARK_VIDEO_DOC]: ARK_VIDEO_PAGE },
    {
      kling: { inputMethods: ['video'] },
      'vega-1.5-pro': { inputMethods: ['video'] },
      'seedance-2-0': { inputMethods: ['text'] },
      'vega-empty': { inputMethods: ['image'] },
    },
  );
  const { items } = await fetchModelAutofill(
    targets.map((target) => ({ ...target, operation: 'video.generate' })),
    [],
    new AbortController().signal,
    transport,
  );
  expect(transport).toHaveBeenCalledTimes(targets.length);
  for (const [index, item] of items.entries()) {
    expect(item).toMatchObject({
      status: 'failed',
      fields: {},
      officialDocs: { status: 'unsupported_vendor', reason: 'NO_MEDIA_INPUT' },
      warnings: index < 3 ? ['ONELINK_REJECTS_IMAGE'] : [],
    });
    expect(item).not.toHaveProperty('videoReferences');
  }
});

it('only warns about a denied input if the route or a matching positive reference limit needs it', async () => {
  const ids = ['doubao-seedance-1-5-pro', 'seedance-2.0', 'seedance-2.5-flash'];
  const transport = transportFor(
    { [ARK_VIDEO_DOC]: ARK_VIDEO_PAGE.replace('参考音频 0–5 段', '参考音频 0–0 段') },
    Object.fromEntries(ids.map((id) => [id, { inputMethods: ['text', 'image'] }])),
  );
  const { items } = await fetchModelAutofill(
    ids.map((rawModelId) => ({ rawModelId, operation: 'video.generate', draft: arkDraft })),
    [],
    new AbortController().signal,
    transport,
  );
  expect(items.map(({ warnings }) => warnings)).toEqual([
    [],
    ['ONELINK_REJECTS_VIDEO', 'ONELINK_REJECTS_AUDIO'],
    ['ONELINK_REJECTS_VIDEO'],
  ]);
  expect(items[0]).not.toHaveProperty('videoReferences');
  expect(items[0]?.fields.inputFormats?.image).toContain('image/png');
  expect(items[1]?.videoReferences).toEqual({ maxImages: 9, maxVideos: 0, maxAudios: 0 });
  expect(items[2]?.videoReferences).toEqual({ maxImages: 10, maxVideos: 0, maxAudios: 0 });
});

it('keeps nine-field batch specs independent of missing, null and malformed extensions', async () => {
  const details = {
    absent: {},
    nullable: { inputMethods: null, featureReasoning: null },
    badMethods: { inputMethods: ['image', 1] },
    badReasoning: { featureReasoning: 1 },
    reasoning: { inputMethods: ['image'], featureReasoning: true },
  };
  const ids = Object.keys(details);
  const transport = transportFor(
    {},
    Object.fromEntries(
      Object.entries(details).map(([id, data]) => [
        id,
        { ...data, contextWindow: 128, contextWindowUnit: 'k' },
      ]),
    ),
  );
  const signal = new AbortController().signal;
  expect(await fetchModelSpecs(ids, signal, transport)).toEqual(
    ids.map((rawModelId) => ({
      rawModelId,
      status: 'ok',
      contextWindow: 128_000,
      maxOutputTokens: null,
      supportsVision: null,
      contextRange: null,
      maxOutputRange: null,
      activeChannelCount: 0,
      warnings: ['MAX_OUTPUT_MISSING'],
    })),
  );
  const { items } = await fetchModelAutofill(
    ids.map((rawModelId) => ({ rawModelId, operation: 'chat' })),
    [],
    signal,
    transport,
  );
  const invalid = { status: 'failed', errorCode: 'UPSTREAM_RESPONSE_INVALID' };
  expect(items.map((item) => item.onelink)).toEqual([
    { status: 'ok' },
    { status: 'ok' },
    invalid,
    invalid,
    { status: 'ok' },
  ]);
  expect(items[1]?.fields).toEqual({ contextWindow: 128_000 });
  expect(items[4]?.fields).toEqual({
    contextWindow: 128_000,
    inputModalities: ['text', 'image'],
    reasoningSupported: true,
  });
});

it('keeps the detail declarations through list fallback when docs fail', async () => {
  const transport = vi.fn<ModelTransport>(async (url) => {
    if (url === ONELINK_DETAIL + 'new')
      return onelinkDetail('new', { inputMethods: ['text', 'image'], featureReasoning: true });
    if (url === ONELINK_LIST)
      return Response.json({
        code: 0,
        data: { models: [{ modelId: 'new', contextWindow: 1, contextWindowUnit: 'm' }] },
      });
    return new Response(null, { status: 503 });
  });
  const { items } = await fetchModelAutofill(
    [{ rawModelId: 'new', operation: 'chat' }],
    [routeRecord('new', 'chat', { capability_metadata: { inputModalities: ['text'] } })],
    new AbortController().signal,
    transport,
  );
  expect(transport.mock.calls.map(([url]) => url)).toEqual([
    ONELINK_DETAIL + 'new',
    ONELINK_LIST,
    OPENAI_CHAT_DOC,
  ]);
  expect(items[0]).toMatchObject({
    status: 'ok',
    fields: {
      contextWindow: 1_000_000,
      inputModalities: ['text', 'image'],
      reasoningSupported: true,
    },
    officialDocs: { status: 'upstream_unreachable', reason: 'UPSTREAM_UNAVAILABLE' },
    warnings: ['MAX_OUTPUT_MISSING'],
  });
  expect(items[0]!.fields).not.toHaveProperty('inputFormats');
});

it('does not borrow a flash limit without a matching variant or unqualified series', async () => {
  const page = ARK_VIDEO_PAGE.replace(/^.*Seedance-2\.5\*\*：.*$/m, '');
  const { items } = await fetchModelAutofill(
    ['seedance-2-5', 'seedance-v2.5-lite', 'seedance-1.5-pro'].map((rawModelId) => ({
      rawModelId,
      operation: 'video.generate',
      draft: arkDraft,
    })),
    [],
    new AbortController().signal,
    transportFor({ [ARK_VIDEO_DOC]: page }, {}),
  );
  for (const item of items) {
    expect(item).not.toHaveProperty('videoReferences');
    expect(item.officialDocs.status).toBe('ok');
  }
  expect(items[2]!.fields.inputFormats?.image).not.toContain('image/heic');
});

it.each([' ', '\u00a0', '\u3000'])(
  'matches complete variant names separated by %j and ignores the new badge',
  async (space) => {
    const page = [
      'Seedance 2.5' + space + 'Max new：参考图片 11 张、参考视频 6 个、参考音频 3 段。',
      'Seedance 2.5 Pro\tFast：参考图片 12 张、参考视频 5 个、参考音频 4 段。',
      'Seedance 2.5 Pro：参考图片 7 张、参考视频 1 个、参考音频 2 段。',
      'Seedance 2.5 new\nInputs：参考图片 9 张、参考视频 2 个、参考音频 1 段。',
      'Seedance 2.0\nInputs：参考图片 6 张、参考视频 2 个、参考音频 1 段。',
      '传入单张图片要求 格式：PNG',
    ].join('\n');
    const ids = [
      'seedance-v2-5-max-261115',
      'seedance-2.5-pro-fast',
      'seedance-2.5-pro',
      'seedance-2.5',
      'seedance-2.5-lite',
      'seedance-2.0',
    ];
    const { items } = await fetchModelAutofill(
      ids.map((rawModelId) => ({ rawModelId, operation: 'video.generate', draft: arkDraft })),
      [],
      new AbortController().signal,
      transportFor({ [ARK_VIDEO_DOC]: page }, {}),
    );
    expect(items.map((item) => item.videoReferences?.maxImages)).toEqual([11, 12, 7, 9, 9, 6]);
  },
);

it('does not report success when a confirmed kind has no matching Seedance limit and the draft has no inputs', async () => {
  const rawModelId = 'seedance-1.5-pro';
  const transport = transportFor(
    { [ARK_VIDEO_DOC]: ARK_VIDEO_PAGE },
    {
      [rawModelId]: { inputMethods: ['text', 'image'] },
    },
  );
  const { items } = await fetchModelAutofill(
    [{ rawModelId, operation: 'video.generate', draft: { ...arkDraft, videoMediaKinds: [] } }],
    [],
    new AbortController().signal,
    transport,
  );
  expect(transport).toHaveBeenCalledTimes(2);
  expect(items[0]).toMatchObject({
    status: 'failed',
    fields: {},
    warnings: [],
    officialDocs: { status: 'parse_failed', reason: 'REFERENCE_LIMITS_MISSING' },
  });
  expect(items[0]).not.toHaveProperty('videoReferences');
});

it('omits empty limits on failures and keeps a declaration independent of missing MIME', async () => {
  const route = {
    rawModelId: 'image',
    operation: 'image.generate',
    vendor: 'openai',
    driver: 'openai-images',
    submitPath: '/v1/images/generations',
    mediaKinds: ['image'],
  } as const;
  const transport = vi
    .fn<ModelTransport>()
    .mockResolvedValueOnce(Response.redirect('https://platform.openai.com/elsewhere'))
    .mockResolvedValueOnce(Response.redirect('https://other.invalid/elsewhere'))
    .mockResolvedValueOnce(new Response('no declaration'))
    .mockResolvedValueOnce(new Response('Supply up to 16 input images.'));
  const read = () =>
    readDocumentSuggestion(route, new AbortController().signal, transport, {
      confirmedKinds: ['image'],
    });
  expect(await read()).toEqual({ status: 'upstream_unreachable', reason: 'UPSTREAM_UNAVAILABLE' });
  const failure = { status: 'parse_failed', reason: 'INPUT_FORMATS_MISSING: image' };
  expect(await read()).toEqual(failure);
  expect(await read()).toEqual({ ...failure, limits: { maxReferenceImages: 16 } });
  expect(transport.mock.calls.map(([url]) => url)).toEqual([
    OPENAI_IMAGE_DOC,
    'https://platform.openai.com/elsewhere',
    OPENAI_IMAGE_DOC,
    OPENAI_IMAGE_DOC,
  ]);
});

it('keeps the detail vision veto when the shared context lookup fails, without changing batch failures', async () => {
  const transport = vi.fn<ModelTransport>(async (url) => {
    if (url === ONELINK_LIST) return new Response(null, { status: 503 });
    if (url === ONELINK_DETAIL + 'no-window')
      return onelinkDetail('no-window', {
        resources: [{ status: 1, supportsImageRecognition: false }],
      });
    return new Response('| File types | PNG |');
  });
  const signal = new AbortController().signal;
  const { items } = await fetchModelAutofill(
    [{ rawModelId: 'no-window', operation: 'chat' }],
    [routeRecord('no-window', 'chat', {})],
    signal,
    transport,
  );
  expect(transport.mock.calls.map(([url]) => url)).toEqual([
    ONELINK_DETAIL + 'no-window',
    ONELINK_LIST,
  ]);
  const failure = { status: 'failed', errorCode: 'UPSTREAM_UNAVAILABLE' };
  expect(items[0]).toMatchObject({
    fields: { inputModalities: ['text'] },
    onelink: failure,
    warnings: ['MAX_OUTPUT_MISSING', 'VISION_DISABLED_BY_ONELINK'],
    officialDocs: { status: 'skipped', reason: 'VISION_DISABLED_BY_ONELINK' },
  });
  expect(await fetchModelSpecs(['no-window'], signal, transport)).toEqual([
    { rawModelId: 'no-window', ...failure },
  ]);
});

it('treats an empty input declaration as unknown without suppressing chat formats', async () => {
  const transport = transportFor(
    { [OPENAI_CHAT_DOC]: '| File types | PNG |' },
    {
      empty: {
        inputMethods: [],
        featureReasoning: false,
        contextWindow: 32,
        contextWindowUnit: 'k',
      },
    },
  );
  const { items } = await fetchModelAutofill(
    [{ rawModelId: 'empty', operation: 'chat' }],
    [routeRecord('empty', 'chat', {})],
    new AbortController().signal,
    transport,
  );
  expect(items[0]?.fields).toEqual({
    contextWindow: 32_000,
    inputFormats: { image: ['image/png'], video: [], audio: [] },
  });
  expect(items[0]?.warnings).toEqual(['MAX_OUTPUT_MISSING', 'ONELINK_UNCONFIRMED']);
});

it('waits for all details before docs and limits each phase to four requests in flight', async () => {
  const targets = Array.from({ length: 9 }, (_, index) => ({
    rawModelId: 'vision-' + index,
    operation: 'chat' as const,
    draft: { vendor: 'openai', driver: 'openai-chat', submitPath: '/v1/chat/completions' },
  }));
  let active = 0,
    peak = 0,
    detailsCompleted = 0;
  const atPageStart: number[] = [];
  const transport = vi.fn<ModelTransport>(async (url) => {
    peak = Math.max(peak, ++active);
    if (url === OPENAI_CHAT_DOC) atPageStart.push(detailsCompleted);
    await new Promise<void>((resolve) => setImmediate(resolve));
    active--;
    if (url === OPENAI_CHAT_DOC) return new Response('| File types | JPEG |');
    detailsCompleted++;
    return onelinkDetail(url.slice(ONELINK_DETAIL.length), {
      contextWindow: 32,
      contextWindowUnit: 'k',
      inputMethods: ['image'],
    });
  });
  const { items } = await fetchModelAutofill(targets, [], new AbortController().signal, transport);
  expect(peak).toBe(4);
  expect(atPageStart).toEqual(targets.map(() => targets.length));
  expect(items.map((item) => item.rawModelId)).toEqual(targets.map((target) => target.rawModelId));
  expect(items.every((item) => item.fields.inputFormats?.image.includes('image/jpeg'))).toBe(true);
});

it('never selects a document from a different operation or a disabled image input', async () => {
  const draft = { vendor: 'openai', driver: 'openai-images', submitPath: '/v1/images/generations' };
  const transport = transportFor(
    { [OPENAI_IMAGE_DOC]: 'Supply up to 16 input images. Each must be a PNG file.' },
    {},
  );
  const { items } = await fetchModelAutofill(
    [
      { rawModelId: 'shared', operation: 'chat', draft },
      {
        rawModelId: 'shared',
        operation: 'image.generate',
        draft: { ...draft, acceptsReferences: false },
      },
      {
        rawModelId: 'shared',
        operation: 'video.generate',
        draft: { ...draft, videoMediaKinds: ['image'] },
      },
      { rawModelId: 'shared', operation: 'audio.clone', draft },
    ],
    [],
    new AbortController().signal,
    transport,
  );
  expect(transport).toHaveBeenCalledTimes(1);
  for (const item of items)
    expect(item).toMatchObject({
      status: 'failed',
      fields: {},
      officialDocs: { status: 'unsupported_vendor' },
    });
});
